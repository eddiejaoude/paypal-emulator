import type { Locator, Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { test, expect } from "./support/coverage-fixture";
import { MODE_LABEL } from "@/lib/mode-copy";
import { authed, createOrder } from "./support/api";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
} from "./support/axe";
import { settingsUrl } from "./support/settings";
import { snippetCard } from "./support/snippet-card";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * The two onboarding pages no spec ever opened (#73 §2.5): the Connect wizard
 * — three step tabs, its client flavours, and the copy buttons that are the
 * whole point of a page made of code samples — and the Sandbox Accounts page,
 * which exists to say the honest thing (PayPal has no REST endpoint for test
 * accounts) rather than render an empty list.
 */

/**
 * The client-flavor tabs in order. The SDK leads (#308) and the HTTP recipe
 * for every other language is last (#1031). Walked by name, so a fifth
 * flavor fails the order assertion rather than a hard-coded count.
 */
const FLAVOR_NAMES = [
  "Official SDK",
  "Fetch client (offline)",
  "Server Action",
  "HTTP (any language)",
] as const;

/**
 * Every `PAYPAL_API_BASE=` value the page currently shows a developer, from
 * the snippets and the prose alike. The one commented-out line step 3 offers
 * for going straight to PayPal is left out: it is the documented exception,
 * asserted on its own.
 */
async function baseUrlsShown(page: Page): Promise<string[]> {
  const text = await page.getByRole("main").innerText();
  // Up to a space or a comma: step 3's prose runs a comma straight on.
  return [...text.matchAll(/(?<!# )PAYPAL_API_BASE=(https?:\/\/[^\s,]+)/g)].map(
    ([, url]) => url ?? "",
  );
}

/**
 * Tab from wherever focus is until it has entered `panel` and left it again,
 * and count the Copy buttons it landed on. Throws if focus never leaves, so a
 * trap fails here rather than as a timeout.
 */
async function copyButtonsReachedByTab(
  page: Page,
  panel: Locator,
): Promise<number> {
  let entered = false;
  let copies = 0;
  for (let presses = 0; presses < 80; presses++) {
    await page.keyboard.press("Tab");
    const focus = await panel.evaluate((el) => {
      const active = document.activeElement;
      return {
        inside: el.contains(active),
        isCopy:
          active instanceof HTMLButtonElement &&
          active.textContent?.trim() === "Copy",
      };
    });
    if (focus.inside) {
      entered = true;
      if (focus.isCopy) copies++;
    } else if (entered) {
      return copies;
    }
  }
  throw new Error("Tab never left the Connect panel");
}

/** Select a Connect step by its tab, and hand back the panel it names. */
async function openStep(page: Page, name: string): Promise<Locator> {
  const tab = page
    .getByRole("tablist", { name: "Connect steps" })
    .getByRole("tab", { name });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  return page.getByRole("tabpanel", { name, exact: true });
}

/**
 * Step 2's handler frameworks in order (#1240), each with its cards and a
 * line only its handler carries.
 */
const FRAMEWORKS = [
  {
    name: "Next.js",
    cards: ["app/api/webhooks/paypal/route.ts"],
    marker: "await req.text()",
  },
  {
    name: "Laravel (PHP)",
    cards: ["routes/web.php", "config/services.php", "bootstrap/app.php"],
    marker: "validateCsrfTokens",
  },
  {
    name: "Django (Python)",
    cards: ["views.py", "urls.py"],
    marker: "csrf_exempt",
  },
] as const;

const FIRE = "Fire PAYMENT.CAPTURE.COMPLETED at my handler";

test.describe("Connect wizard", () => {
  test("every step tab selects its own panel", async ({ page }) => {
    await page.goto("/dashboard/connect");
    await expect(
      page.getByRole("heading", { level: 1, name: "Connect your app" }),
    ).toBeVisible();

    // Offline is what this server is, and the wizard must say so rather than
    // implying an account is already wired up. Scoped to <main> and exact:
    // the sidebar's API-target badge and its pin reason carry the same words
    // (#298 named both controls after the target). The label comes from
    // lib/mode-copy so it cannot drift from the pill it asserts; the wording
    // this line used to carry, "Offline · emulator running", outlived #298.
    await expect(
      page.getByRole("main").getByText(MODE_LABEL.offline, { exact: true }),
    ).toBeVisible();

    const tabs = page.getByRole("tablist", { name: "Connect steps" });
    const steps: Array<[string, string]> = [
      ["1. Connect your app", "Set up your PayPal client"],
      ["2. Receive webhooks", "Receive webhooks locally"],
      ["3. Switch to sandbox", "Switch to PayPal's sandbox"],
    ];
    for (const [tabName, heading] of steps) {
      const tab = tabs.getByRole("tab", { name: tabName });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      // The selected step's panel is the one this tab points at. (Step 1
      // nests its own client-flavour tabpanel, so the panel is identified by
      // its heading rather than by counting panels.)
      await expect(
        page.getByRole("tabpanel").filter({ hasText: heading }),
      ).toBeVisible();
    }
  });

  test("the arrow keys move between step tabs, selection following focus", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const tabs = page.getByRole("tablist", { name: "Connect steps" });
    const first = tabs.getByRole("tab", { name: "1. Connect your app" });
    await first.click();
    await first.press("ArrowRight");

    const second = tabs.getByRole("tab", { name: "2. Receive webhooks" });
    await expect(second).toHaveAttribute("aria-selected", "true");
    await expect(second).toBeFocused();
  });

  test("each client flavour shows its own sample", async ({ page }) => {
    await page.goto("/dashboard/connect");
    const flavours = page.getByRole("tablist", { name: "Client flavor" });

    await flavours.getByRole("tab", { name: "Official SDK" }).click();
    await expect(
      page.getByText("lib/paypal.ts", { exact: true }),
    ).toBeVisible();
    // The SDK has no base URL, so its offline path is the preload (#308):
    // the file itself, and the start line that aims it at PayPal Emulator's proxy.
    await expect(
      page.getByText("paypal-emulator-redirect.mjs", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator("div")
        .filter({
          has: page.getByText("terminal", { exact: true }),
          hasText: "npm run dev",
        })
        .last(),
    ).toContainText(
      "/api/paypal NODE_OPTIONS=--import=./paypal-emulator-redirect.mjs",
    );

    await flavours.getByRole("tab", { name: "Fetch client (offline)" }).click();
    await expect(
      page.getByText("lib/paypal-offline.ts", { exact: true }),
    ).toBeVisible();
    // The offline flavour is the one that needs no account, so the base URL
    // it reads has to be on screen with it. That is the one .env above the
    // tabs, and it names the recording proxy, which reaches the emulator and
    // records the call (#1016); `/api/mock` answered the same calls unrecorded.
    const env = snippetCard(page, ".env (your app)");
    await expect(env).toBeVisible();
    await expect(env).toContainText("/api/paypal");
    await expect(env).not.toContainText("/api/mock");

    await flavours.getByRole("tab", { name: "Server Action" }).click();
    await expect(
      page.getByText("app/checkout/actions.ts", { exact: true }),
    ).toBeVisible();

    // Every other language (#1031): the curl pair against the same base,
    // and the Python SDK's one host override, both reading the .env above.
    await flavours.getByRole("tab", { name: "HTTP (any language)" }).click();
    const curl = snippetCard(page, "terminal");
    await expect(curl).toContainText('"$PAYPAL_API_BASE/v1/oauth2/token"');
    await expect(curl).toContainText('"$PAYPAL_API_BASE/v2/checkout/orders"');
    await expect(curl).not.toContainText("api-m.sandbox.paypal.com");
    // The tool the token step needs is named on the card itself.
    await expect(curl).toContainText("# Needs curl and jq.");
    const python = snippetCard(page, "app.py");
    await expect(python).toContainText(
      'Configuration.environments[Environment.SANDBOX][Server.DEFAULT] = os.environ["PAYPAL_API_BASE"]',
    );
    // Two Copy buttons on one panel, told apart by what they copy.
    await expect(
      curl.getByRole("button", { name: "Copy terminal recipe" }),
    ).toBeVisible();
    await expect(
      python.getByRole("button", { name: "Copy app.py" }),
    ).toBeVisible();
    await expect(page.getByText("PHP, Java and .NET SDKs")).toBeVisible();
  });

  test("Copy puts the sample on the clipboard, not just a label", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");

    // Step 2's environment alternative: the block a scripted start pastes
    // into PayPal Emulator's own environment (#1244). With no target set it
    // names none, so nothing on the page claims one.
    await openStep(page, "2. Receive webhooks");
    const block = snippetCard(
      page,
      "PayPal Emulator's environment (alternative)",
    );
    await block
      .getByRole("button", {
        name: "Copy PayPal Emulator's environment (alternative)",
      })
      .click();
    await expect(block.getByRole("button", { name: "Copied" })).toBeVisible();

    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toContain("PAYPAL_EMULATOR_FORWARD_URL=<your handler URL>");
  });

  test("every tab and step hands out the recording proxy on PayPal Emulator's own port, and a call made with it is recorded", async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");
    // This server is not on 2999: PAYPAL_EMULATOR_MOCK_URL names its own port
    // (playwright.config.ts), the override /docs/configuration documents for that case.
    const port = new URL(page.url()).port;
    expect(port).not.toBe("2999");
    const isProxyOnPort = (url: string) => {
      const parsed = new URL(url);
      return parsed.port === port && parsed.pathname === "/api/paypal";
    };

    const shown: string[] = [];
    const flavours = page.getByRole("tablist", { name: "Client flavor" });
    for (const flavour of FLAVOR_NAMES) {
      const tab = flavours.getByRole("tab", { name: flavour });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      shown.push(...(await baseUrlsShown(page)));
    }
    // The HTTP recipe reads PAYPAL_API_BASE rather than repeating it, and its
    // guard names the value to set, so that value is the served proxy too.
    const guard = /set it to (\S+), as in the \.env above/.exec(
      await snippetCard(page, "terminal").innerText(),
    );
    expect(isProxyOnPort(guard?.[1] ?? ""), guard?.[0]).toBe(true);
    await page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "3. Switch to sandbox" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Switch to PayPal's sandbox" }),
    ).toBeVisible();
    const step3 = snippetCard(page, ".env (your app)");
    await expect(step3).toBeVisible();
    shown.push(...(await baseUrlsShown(page)));

    // Step 1's block on four tabs, the SDK start line, and step 3's prose and
    // snippet: one value, the proxy on the port this PayPal Emulator is served on.
    expect(shown.length).toBeGreaterThanOrEqual(7);
    expect(new Set(shown).size).toBe(1);
    expect(shown.every(isProxyOnPort), shown.join("\n")).toBe(true);

    // Going straight to PayPal is still offered, second, and says what it
    // costs.
    await expect(step3).toContainText(
      "# PAYPAL_API_BASE=https://api-m.sandbox.paypal.com",
    );
    await expect(step3).toContainText(
      "PayPal Emulator does not record calls made this",
    );

    // The value a developer copies from step 1, used as they would use it.
    await page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "1. Connect your app" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Set up your PayPal client" }),
    ).toBeVisible();
    const env = snippetCard(page, ".env (your app)");
    await env.getByRole("button", { name: "Copy" }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const base = /^PAYPAL_API_BASE=(\S+)$/m.exec(copied)?.[1] ?? "";
    expect(base).toBe(shown[0]);

    // Created, then read back by id, both through the copied base URL: the
    // read names the order in its path, so its row can only be this call.
    const { id } = await createOrder(request, { base, amount: "10.16" });
    const read = await request.get(`${base}/v2/checkout/orders/${id}`, {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);
    await page.goto("/dashboard/requests");
    await expect(
      page
        .locator("tbody tr")
        .filter({ hasText: `/v2/checkout/orders/${id}` })
        .first(),
    ).toBeVisible();
  });

  test("the keyboard reaches every step, flavor and copy button, and axe passes on each", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");
    const steps = page.getByRole("tablist", { name: "Connect steps" });
    // Each step's panel by the name its tab gives it (aria-labelledby), so
    // the panel is found whatever its heading level is (#1045).
    const stepPanel = (name: string) =>
      page.getByRole("tabpanel", { name, exact: true });
    const panel = stepPanel("1. Connect your app");

    // The page's h1, then the step's heading at level two (#1045). axe rates
    // heading-order moderate, so the severity-gated audit only logged the h3
    // that used to sit here; this pins it.
    const expectStepOutline = async (
      label: string,
      current: Locator,
      heading: string,
    ) => {
      await expect(
        current.getByRole("heading", { level: 2, name: heading }),
      ).toBeVisible();
      await expectNoViolationsOfRule(page, label, "heading-order");
    };

    // Step 1, one flavor at a time: arrow to the flavor, then Tab through.
    const flavours = page.getByRole("tablist", { name: "Client flavor" });
    const flavourTabs = flavours.getByRole("tab");
    await expect(flavourTabs).toHaveText([...FLAVOR_NAMES]);
    for (const [i, name] of FLAVOR_NAMES.entries()) {
      if (i > 0) {
        // ArrowRight from the previous flavor, so the last step of the walk
        // is Server Action to the HTTP recipe (#1031).
        await flavourTabs.nth(i - 1).press("ArrowRight");
        await expect(flavours.getByRole("tab", { name })).toBeFocused();
      }
      const tab = flavours.getByRole("tab", { name });
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await steps.getByRole("tab", { selected: true }).focus();
      const copyButtons = await panel
        .getByRole("button", { name: "Copy" })
        .count();
      expect(copyButtons).toBeGreaterThan(0);
      expect(await copyButtonsReachedByTab(page, panel)).toBe(copyButtons);
      const label = `/dashboard/connect step 1, ${name}`;
      await expectNoSeriousA11yViolations(page, label);
      await expectStepOutline(label, panel, "Set up your PayPal client");
    }

    // Steps 2 and 3, reached by arrow from the step tabs.
    for (const [n, name, heading] of [
      [2, "2. Receive webhooks", "Receive webhooks locally"],
      [3, "3. Switch to sandbox", "Switch to PayPal's sandbox"],
    ] as const) {
      const previous = steps.getByRole("tab").nth(n - 2);
      await previous.focus();
      await previous.press("ArrowRight");
      const tab = steps.getByRole("tab").nth(n - 1);
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(tab).toBeFocused();
      const current = stepPanel(name);
      const copyButtons = await current
        .getByRole("button", { name: "Copy" })
        .count();
      expect(copyButtons).toBeGreaterThan(0);
      expect(await copyButtonsReachedByTab(page, current)).toBe(copyButtons);
      const label = `/dashboard/connect step ${n}`;
      await expectNoSeriousA11yViolations(page, label);
      await expectStepOutline(label, current, heading);
    }

    // A copy button works from the keyboard, not only on click.
    const step3 = stepPanel("3. Switch to sandbox");
    const step3Copy = step3.getByRole("button", { name: "Copy" }).first();
    await step3Copy.focus();
    await page.keyboard.press("Enter");
    await expect(step3.getByRole("button", { name: "Copied" })).toBeVisible();

    // Step 2 once per handler framework (#1240), arrowed to like the
    // flavors: the route-level audit only ever sees step 1.
    await steps.getByRole("tab", { name: "2. Receive webhooks" }).click();
    const step2 = stepPanel("2. Receive webhooks");
    const frameworkTabs = step2
      .getByRole("tablist", { name: "Handler framework" })
      .getByRole("tab");
    for (const [i, { name }] of FRAMEWORKS.entries()) {
      if (i > 0) {
        await frameworkTabs.nth(i - 1).press("ArrowRight");
        await expect(frameworkTabs.nth(i)).toBeFocused();
      }
      await expect(frameworkTabs.nth(i)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await steps.getByRole("tab", { selected: true }).focus();
      const copyButtons = await step2
        .getByRole("button", { name: "Copy" })
        .count();
      expect(await copyButtonsReachedByTab(page, step2)).toBe(copyButtons);
      await expectNoSeriousA11yViolations(
        page,
        `/dashboard/connect step 2, ${name}`,
      );
    }
  });
});

/**
 * Connect step 2 (#1240, #1244, #1248): the inline forward target, the
 * handler per framework, the values a handler verifies with, and the fire
 * control's refusal. This server starts with no forward target, and is
 * shared: handler-coverage.spec.ts asserts the no-target zero state and
 * dashboard.spec.ts that no real delivery exists, so every test that saves
 * a target clears it, pass or fail, and none fires one. The fires that
 * reach a handler run on their own servers: e2e/connect-fire.spec.ts
 * (answered) and e2e/connect-unanswered.spec.ts (nobody listening).
 */
test.describe("Connect step 2", () => {
  let hook: Server;
  let hookUrl = "";

  test.beforeAll(async () => {
    // A listening handler, so the header chip's probe of the saved target
    // finds one.
    hook = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"received":true}');
      });
    });
    const listening = Promise.withResolvers<void>();
    hook.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = hook.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test listener has no TCP port");
    }
    hookUrl = `http://127.0.0.1:${address.port}/api/webhooks/paypal`;
  });

  test.afterAll(async () => {
    const closed = Promise.withResolvers<void>();
    hook.close(() => closed.resolve());
    await closed.promise;
  });

  test.afterEach(async ({ page }) => {
    await page.goto(settingsUrl("webhooks"));
    await page.getByRole("button", { name: "Clear target" }).click();
    await expect(page.getByText("Webhooks: off")).toBeVisible();
  });

  test("the forward target field comes first, empty, and nothing claims a target", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");

    const field = step.getByLabel("Forward target URL");
    await expect(field).toHaveValue("");
    await expect(field).toHaveAttribute(
      "placeholder",
      "http://localhost:3000/api/webhooks/paypal",
    );
    // First in the panel's Tab order, before any snippet.
    await page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { selected: true })
      .focus();
    await page.keyboard.press("Tab");
    await expect(field).toBeFocused();
    // The env var is the alternative, said under the field.
    await expect(
      step.getByText(
        /Set PAYPAL_EMULATOR_FORWARD_URL in PayPal Emulator's environment instead\. It outranks this field\./,
      ),
    ).toBeVisible();
    await expect(step).not.toContainText(
      "PAYPAL_EMULATOR_FORWARD_URL=http://localhost:3000",
    );
  });

  test("a target saved inline applies with no restart, the chip follows, and Settings shows it", async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");

    await step.getByLabel("Forward target URL").fill(hookUrl);
    await step.getByRole("button", { name: "Save target" }).click();
    await expect(
      step.getByTestId("forward-target-form").getByRole("status"),
    ).toContainText("Forward target saved");
    // The header chip is server-rendered by the layout the save revalidated.
    const host = new URL(hookUrl).host;
    await expect(page.getByText("Webhooks: off")).toHaveCount(0);
    await expect(page.getByText(host).first()).toBeVisible();

    // The verification values, each copied exactly (#1244). The certificate
    // URL serves a PEM certificate with no credentials; that a delivery
    // carries the same URL is asserted in e2e/connect-fire.spec.ts.
    await step.getByRole("button", { name: "Copy certificate URL" }).click();
    const certUrl = await page.evaluate(() => navigator.clipboard.readText());
    expect(certUrl).toMatch(/\/api\/mock\/v1\/notifications\/certs\/CERT-/);
    const cert = await request.get(certUrl);
    expect(cert.status()).toBe(200);
    expect(await cert.text()).toMatch(/^-----BEGIN CERTIFICATE-----/);
    await step.getByRole("button", { name: "Copy webhook id" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "PAYPAL_WEBHOOK_ID=WH-MOCK-EP-EMULATOR",
    );

    // Saved on Connect, shown on Settings.
    await page.goto(settingsUrl("webhooks"));
    await expect(page.getByLabel("Forward target URL")).toHaveValue(hookUrl);
  });

  test("a target saved on Settings is the one Connect shows", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));
    await page.getByLabel("Forward target URL").fill(hookUrl);
    await page.getByRole("button", { name: "Save target" }).click();
    await expect(page.getByText("Forward target saved")).toBeVisible();

    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");
    await expect(step.getByLabel("Forward target URL")).toHaveValue(hookUrl);
  });

  test("boundary: a non-loopback target is refused under the field, with focus back in it", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");
    const field = step.getByLabel("Forward target URL");
    await field.fill("http://192.168.1.20:3000/hook");
    await field.press("Enter");

    const alert = step.getByTestId("forward-target-form").getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    // The way to reach a LAN host is the sentence right below.
    await expect(
      step.getByText(
        /forwarding to another machine \(a LAN host or a container\)/,
      ),
    ).toBeVisible();
  });

  test("boundary: with no target the fire is refused, focus goes to the field, and axe passes", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");
    const fire = step.getByRole("button", { name: FIRE });
    await fire.focus();
    await page.keyboard.press("Enter");

    await expect(step.getByRole("alert")).toContainText(
      "No forward target is set",
    );
    // On Connect the next step is the field above, not Settings.
    await expect(step.getByRole("alert")).toContainText(
      "Enter your handler's URL in the forward target field above.",
    );
    await expect(step.getByRole("alert")).not.toContainText("Settings");
    await expect(step.getByLabel("Forward target URL")).toBeFocused();
    await expect(step.getByTestId("fire-result")).toBeEmpty();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/connect step 2, after a refused fire",
    );

    // Space activates it too, and the refusal is announced again.
    await fire.focus();
    await page.keyboard.press("Space");
    await expect(step.getByRole("alert")).toContainText(
      "No forward target is set",
    );
    await expect(step.getByLabel("Forward target URL")).toBeFocused();
  });

  test("the handler framework tabs: arrows, Home and End, one tab stop, and each Copy", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");
    const step = await openStep(page, "2. Receive webhooks");
    const tablist = step.getByRole("tablist", { name: "Handler framework" });
    await expect(tablist.getByRole("tab")).toHaveText(
      FRAMEWORKS.map((f) => f.name),
    );
    const tab = (name: string) => tablist.getByRole("tab", { name });
    // The framework panel, by the tab that names it (aria-labelledby).
    const panel = step.getByRole("tabpanel", {
      name: /^(Next\.js|Laravel \(PHP\)|Django \(Python\))$/,
    });

    // Next.js leads, and only the selected tab is in the Tab order.
    await expect(tab("Next.js")).toHaveAttribute("aria-selected", "true");
    await expect(panel).toContainText("app/api/webhooks/paypal/route.ts");
    await expect(tablist.locator('[tabindex="0"]')).toHaveCount(1);

    await tab("Next.js").focus();
    await page.keyboard.press("ArrowRight");
    await expect(tab("Laravel (PHP)")).toBeFocused();
    await expect(tab("Laravel (PHP)")).toHaveAttribute("aria-selected", "true");
    await expect(panel).toContainText("routes/web.php");
    await expect(panel).toContainText("config/services.php");
    await expect(panel).toContainText("bootstrap/app.php");
    await page.keyboard.press("End");
    await expect(tab("Django (Python)")).toBeFocused();
    await expect(panel).toContainText("views.py");
    await expect(panel).toContainText("urls.py");
    await page.keyboard.press("Home");
    await expect(tab("Next.js")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(tab("Django (Python)")).toBeFocused();
    await expect(tablist.locator('[tabindex="0"]')).toHaveCount(1);
    await expect(tab("Django (Python)")).toHaveAttribute("tabindex", "0");

    // Each framework's Copy puts its own files on the clipboard, and the
    // callout is on every tab.
    for (const { name, cards, marker } of FRAMEWORKS) {
      await tab(name).click();
      await expect(
        step.getByText("No PayPal SDK ships a verify method"),
      ).toBeVisible();
      const copied: string[] = [];
      for (const label of cards) {
        const card = snippetCard(page, label);
        await card.getByRole("button", { name: `Copy ${label}` }).click();
        const text = await page.evaluate(() => navigator.clipboard.readText());
        expect(text).toBe(await card.locator("pre").innerText());
        copied.push(text);
      }
      const all = copied.join("\n");
      expect(all, name).toContain(marker);
      expect(all, name).toContain("PAYMENT.SALE.COMPLETED");
      expect(all, name).toContain("billing_agreement_id");
    }
  });

  test("the framework survives switching steps, is not step 1's flavor, and a reload resets it", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    await openStep(page, "2. Receive webhooks");
    const framework = (name: string) =>
      page
        .getByRole("tablist", { name: "Handler framework" })
        .getByRole("tab", { name });
    const flavor = (name: string) =>
      page
        .getByRole("tablist", { name: "Client flavor" })
        .getByRole("tab", { name });
    await framework("Django (Python)").click();

    await openStep(page, "1. Connect your app");
    await expect(flavor("Official SDK")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await flavor("HTTP (any language)").click();

    await openStep(page, "2. Receive webhooks");
    await expect(framework("Django (Python)")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await openStep(page, "1. Connect your app");
    await expect(flavor("HTTP (any language)")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await page.reload();
    const step = await openStep(page, "2. Receive webhooks");
    await expect(framework("Next.js")).toHaveAttribute("aria-selected", "true");
    await expect(step).toContainText("app/api/webhooks/paypal/route.ts");
  });
});

test.describe("Sandbox Accounts page", () => {
  test("says where accounts live instead of rendering an empty list", async ({
    page,
  }) => {
    await page.goto("/dashboard/accounts");
    await expect(
      page.getByRole("heading", { level: 1, name: "Sandbox Accounts" }),
    ).toBeVisible();

    // The honest claim: no REST endpoint, so a link to the portal.
    await expect(page.getByText(/Developer Dashboard/).first()).toBeVisible();
    await expect(
      page.locator('a[href*="developer.paypal.com"]').first(),
    ).toBeVisible();

    // This server has no stored profile, so the page has to say PayPal Emulator cannot
    // act as the sandbox app the accounts belong to — and where to fix that.
    // "No sandbox credentials" was the pre-profile wording; the notice now
    // points at the header "+", because that is where a sandbox is added and
    // there is no .env.local pair to reach for any more. It named Settings
    // for as long as that control did not ship — pointing a zero-profile
    // developer at a button that is not there is worse than pointing them one
    // click further away — and Phase 4 ships it.
    //
    // The nudge is matched with the sentence that precedes it, not on its
    // own: the layout's data-source strip carries the identical "add a
    // sandbox with + in the header" wording on this server, so the shorter
    // pattern resolved to two elements and failed strict mode.
    await expect(page.getByText("No sandbox yet")).toBeVisible();
    await expect(
      page.getByText(
        /Sandbox accounts belong to a sandbox app\. Add a sandbox with \+ in the header/,
      ),
    ).toBeVisible();
  });

  test("the sidebar link reaches the page from the dashboard", async ({
    page,
  }) => {
    // accounts/loading.tsx is NOT asserted here: the page has no async work
    // (it only reads hasStoredCredentials(), synchronously), so the loader
    // shows only when the navigation is held at the server once its loading
    // shell is prefetched. e2e/dashboard.spec.ts ("the Accounts loader is a
    // status region") and e2e/a11y.spec.ts do that; this test only follows
    // the link.
    await page.goto("/dashboard");
    await page.getByRole("link", { name: "Accounts" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/accounts/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Sandbox Accounts" }),
    ).toBeVisible();
  });
});
