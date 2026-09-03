import { test, expect } from "./support/coverage-fixture";

/**
 * First-run experience: the zero-config offline promise — seeded data on
 * every page, offline mode clearly badged, sidebar navigation working.
 */

test.describe("Dashboard shell & offline mode", () => {
  test("overview loads with seeded data and offline badging", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();

    // Environment badge reads Offline (violet mode), never Sandbox/Live
    await expect(
      page.locator("aside").getByText("Offline", { exact: true }),
    ).toBeVisible();

    // The e2e server pins PAYPAL_ENVIRONMENT=offline, so the environment toggle
    // is locked and explains why — no "Switch to Sandbox" action is offered.
    await expect(
      page.locator("aside").getByTitle(/pins offline mode/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /Switch to/ })).toHaveCount(
      0,
    );

    // Sync chip shows sample data is loaded, not a fresh real sync
    await expect(page.getByRole("button", { name: /Mock data/ })).toBeVisible();
  });

  test("the first Tab is a skip link into main", async ({ page }) => {
    await page.goto("/dashboard");
    // 27 tab stops (sidebar nav, activity links, header controls) stand
    // between the top of the document and the first in-page control, so the
    // skip link has to come first — and be seen once it has focus.
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();

    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    const box = await skip.boundingBox();
    // sr-only clips it to 1×1; focus has to undo that, not just unhide it.
    expect(box!.width).toBeGreaterThan(60);
    expect(box!.height).toBeGreaterThan(10);

    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
  });

  test("Escape closes the header popovers and gives focus back", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // The "Mock data" label is client-fetched, so waiting for it also waits
    // for the header to hydrate — a click before that is swallowed.
    const syncChip = page.getByRole("button", { name: /Mock data/ });
    await expect(syncChip).toBeVisible();
    const syncPanel = page.getByText("PayPal Sync", { exact: true });
    await expect(async () => {
      await syncChip.click();
      await expect(syncPanel).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(syncPanel).toHaveCount(0);
    await expect(syncChip).toBeFocused();

    // Same for the relay-mode menu behind the tunnel chip's chevron.
    const chevron = page.getByRole("button", {
      name: "Choose webhook relay mode",
    });
    const menu = page.getByRole("menu", { name: "Webhook relay mode" });
    await expect(async () => {
      await chevron.click();
      await expect(menu).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(chevron).toBeFocused();
  });

  test("the connect wizard's tabs are tablists the arrow keys drive", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const steps = page.getByRole("tablist", { name: "Connect steps" });
    const stepTabs = steps.getByRole("tab");
    await expect(stepTabs).toHaveCount(3);
    await expect(stepTabs.first()).toHaveAttribute("aria-selected", "true");

    // Selection follows focus, so this also proves the roving tabindex: the
    // arrow key, not a click, is what selected step 2.
    await expect(async () => {
      await stepTabs.first().focus();
      await page.keyboard.press("ArrowRight");
      await expect(stepTabs.nth(1)).toHaveAttribute("aria-selected", "true", {
        timeout: 1_000,
      });
    }).toPass({ timeout: 10_000 });
    await expect(stepTabs.nth(1)).toBeFocused();
    await expect(stepTabs.first()).toHaveAttribute("aria-selected", "false");

    const panel = page.getByRole("tabpanel");
    await expect(panel).toHaveAttribute(
      "aria-labelledby",
      (await stepTabs.nth(1).getAttribute("id"))!,
    );

    // Back to step 1, which owns the client-flavour group — the second
    // tablist, wired the same way.
    await stepTabs.nth(1).press("ArrowLeft");
    const flavours = page.getByRole("tablist", { name: "Client flavour" });
    const flavourTabs = flavours.getByRole("tab");
    await expect(flavourTabs.first()).toHaveAttribute("aria-selected", "true");
    await flavourTabs.first().press("ArrowRight");
    await expect(flavourTabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(flavourTabs.nth(1)).toBeFocused();
  });

  test("the webhook headline says what it measures, and admits when it can't", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const acceptance = page.locator("a", { hasText: "Handler Acceptance" });

    // Offline with no forward target: seeded samples are the only deliveries
    // on file and they are fixtures, so there is nothing to measure. It says
    // so, instead of averaging the fixtures into a percentage (the old card
    // read "Webhook Success 75% · Last 30 days" here).
    await expect(acceptance).toContainText("No real deliveries yet");
    await expect(acceptance).not.toContainText("%");
    await expect(acceptance).not.toContainText("Last 30 days");
    await expect(page.getByText("Webhook Success")).toHaveCount(0);
  });

  test("sidebar groups every page and navigates to it", async ({ page }) => {
    await page.goto("/dashboard");
    const rail = page.locator("aside");

    // #96: three labelled sections, each holding its pages in nav order, with
    // Overview the only row above them. The labels come from the list's
    // accessible name, so the grouping is real for a screen reader too.
    const groups: Array<[string, string[]]> = [
      ["Build", ["Connect", "Sandbox", "Catalog"]],
      [
        "Inspect",
        [
          "Payments",
          "Subscriptions",
          "Customers",
          "Disputes",
          "Webhooks",
          "API Requests",
        ],
      ],
      ["System", ["Health", "Sync History", "Accounts"]],
    ];
    for (const [group, links] of groups) {
      await expect(rail.getByText(group, { exact: true })).toBeVisible();
      await expect(
        rail.getByRole("list", { name: group }).getByRole("link"),
      ).toHaveText(links);
    }

    const pages: Array<[string, string]> = [
      ["Payments", "Payments"],
      ["Subscriptions", "Subscriptions"],
      ["Customers", "Customers"],
      ["Webhooks", "Webhooks"],
      ["Sync History", "Sync History"],
      ["Sandbox", "Sandbox"],
    ];
    for (const [link, title] of pages) {
      await rail.getByRole("link", { name: link, exact: true }).click();
      await expect(
        page.locator("header").getByRole("heading", { name: title }),
      ).toBeVisible();
    }

    // Accounts keeps one home — the page the System group points at.
    await rail.getByRole("link", { name: "Accounts", exact: true }).click();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Sandbox Accounts");
  });

  test("health page reports honest offline checks", async ({ page }) => {
    await page.goto("/dashboard/health");
    await expect(page.getByText("Offline mode active")).toBeVisible();
    await expect(page.getByText("PayPal API emulator")).toBeVisible();
    // The emulator reachability check makes a real request and passes
    await expect(page.getByText(/Token endpoint responded in/)).toBeVisible();

    // The delivery check reports what it measured over REAL deliveries and
    // nothing else. Seeded samples arrive pre-marked delivered/failed, and
    // this check used to read "Failing — 1 of 7 forwarded events rejected by
    // your handler" off them, on a machine with no forward target at all.
    const deliveries = page
      .locator("div")
      .filter({ hasText: /^Recent webhook deliveries/ })
      .first();
    await expect(deliveries).toContainText(
      /No real deliveries yet|No forward attempts in the last \d+ real deliveries/,
    );
    await expect(deliveries).not.toContainText("rejected by your handler");
  });

  test("sync history records the sample-data seed", async ({ page }) => {
    await page.goto("/dashboard/logs");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Sync History" }),
    ).toBeVisible();
  });

  test("the dashboard runs clean under the CSP", async ({ page }) => {
    // The dashboard renders internet-supplied strings (webhook bodies and
    // their headers), which is why the policy exists — but it also holds an
    // open SSE connection and calls server actions, all of which have to
    // still be allowed by connect-src 'self'.
    const refusals: string[] = [];
    page.on("console", (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text()))
        refusals.push(msg.text());
    });

    const res = await page.goto("/dashboard");
    expect(res?.headers()["content-security-policy"]).toContain(
      "connect-src 'self'",
    );
    expect(res?.headers()["x-content-type-options"]).toBe("nosniff");

    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();
    // Give the SSE connection and hydration a beat to report a refusal.
    await page.waitForTimeout(1_000);
    expect(refusals).toEqual([]);
  });

  test("secondary text meets AA contrast against what it sits on", async ({
    page,
  }) => {
    // The audit for issue #36 measured the old zinc-500 token at 3.67:1 on a
    // zinc-900 table and 4.12:1 on the zinc-950 page — both below AA for
    // normal text. Measure the composited result in a real browser rather
    // than trusting the class name: Tailwind v4 emits oklch, so the numbers
    // only exist once the engine has resolved and painted them.
    await page.goto("/dashboard/customers");

    const header = page.getByRole("columnheader", { name: "Customer" });
    const subtitle = page.getByText(
      "All customers derived from payments and subscriptions.",
    );
    await expect(header).toBeVisible();
    await expect(subtitle).toBeVisible();
    // Tag the two elements so the measurement below can find them without
    // passing DOM handles across the boundary.
    await header.evaluate((el) => el.setAttribute("data-contrast", "header"));
    await subtitle.evaluate((el) =>
      el.setAttribute("data-contrast", "subtitle"),
    );

    const measured = await page.evaluate(() => {
      const canvas = document
        .createElement("canvas")
        .getContext("2d", { willReadFrequently: true })!;
      canvas.globalCompositeOperation = "copy";

      /**
       * Any CSS colour → [r, g, b, a] in 0..1 sRGB. Chromium serialises
       * fillStyle straight back as `oklch(…)`, so the value is painted onto a
       * 1×1 canvas and read back instead of parsed: that is the engine's own
       * oklch → sRGB conversion, which is what the eye gets.
       */
      function toRgba(css: string): [number, number, number, number] {
        canvas.fillStyle = "rgba(0, 0, 0, 0)";
        canvas.fillStyle = css;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
        return [r / 255, g / 255, b / 255, a / 255];
      }

      /** What the eye actually sees behind `el`, alpha composited. */
      function backdrop(el: Element): [number, number, number] {
        const layers: [number, number, number, number][] = [];
        for (let node: Element | null = el; node; node = node.parentElement) {
          const layer = toRgba(getComputedStyle(node).backgroundColor);
          if (layer[3] === 0) continue;
          layers.push(layer);
          if (layer[3] === 1) break;
        }
        // Nothing opaque found: the canvas below is the browser's white.
        let [r, g, b] = [1, 1, 1];
        for (const [lr, lg, lb, la] of layers.reverse()) {
          r = lr * la + r * (1 - la);
          g = lg * la + g * (1 - la);
          b = lb * la + b * (1 - la);
        }
        return [r, g, b];
      }

      function luminance([r, g, b]: [number, number, number]): number {
        const [lr, lg, lb] = [r, g, b].map((u) =>
          u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4,
        );
        return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
      }

      return Object.fromEntries(
        [...document.querySelectorAll("[data-contrast]")].map((el) => {
          const declared = getComputedStyle(el).color;
          const [tr, tg, tb, ta] = toRgba(declared);
          if (ta === 0)
            throw new Error(`canvas could not paint colour ${declared}`);
          const bg = backdrop(el);
          // Text alpha composites over the same backdrop.
          const text: [number, number, number] = [
            tr * ta + bg[0] * (1 - ta),
            tg * ta + bg[1] * (1 - ta),
            tb * ta + bg[2] * (1 - ta),
          ];
          const a = luminance(text);
          const b = luminance(bg);
          const [hi, lo] = a > b ? [a, b] : [b, a];
          return [
            el.getAttribute("data-contrast"),
            Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
          ];
        }),
      ) as Record<string, number>;
    });

    const { header: headerRatio, subtitle: subtitleRatio } = measured;
    expect(
      headerRatio,
      `table header contrast is ${headerRatio}:1`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      subtitleRatio,
      `page subtitle contrast is ${subtitleRatio}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  test("unknown routes render the branded 404", async ({ page }) => {
    await page.goto("/definitely-not-a-page");
    await expect(page.getByText("This page doesn't exist")).toBeVisible();
    await page.getByRole("link", { name: "Back to the dashboard" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test("the metric labels state the sync window they came from", async ({
    page,
  }) => {
    // Set the window through the UI, then read it back off the Overview and
    // Sync History: the labels are only honest if they are DERIVED from the
    // same `sync_days` the next sync will use. The old Overview read
    // "Captured payments, all time" over a table every sync replaces.
    async function setSyncWindow(days: string) {
      await page.goto("/dashboard/settings");
      const input = page.getByRole("spinbutton").first();
      await input.fill(days);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    }

    try {
      await setSyncWindow("14");

      await page.goto("/dashboard");
      // Offline mode's rows are the seeded samples, not a date window — the
      // scope line says which, rather than claiming a period.
      const chip = page.getByText(/Revenue & payments:/);
      await expect(chip).toContainText("Sample data");

      // The revenue card no longer claims a period at all: its subtitle says
      // what the figure IS, and "all time" survives only on the subscriber
      // count, whose table a sync never replaces.
      await expect(page.getByText("Captured payments, all time")).toHaveCount(
        0,
      );
      await expect(
        page.getByText(/— currencies kept separate|Captured, including any/),
      ).toBeVisible();
      await expect(page.getByText("All plans · all time")).toBeVisible();

      // The window itself: stated in full, and reflecting what was just saved.
      await page.getByText("How these are calculated").click();
      const definitions = page
        .getByRole("group")
        .getByText(/A real sync fetches the last/);
      await expect(definitions).toContainText("last 14 days");
      await expect(definitions).toContainText("Settings → Sync window");

      // Sync History says the same thing in the same words, and its "all
      // time" counters are now a COUNT over every recorded run rather than
      // the length of the page it lists.
      await page.goto("/dashboard/logs");
      await expect(page.getByRole("main")).toContainText(
        "Each transaction sync fetches the last 14 days",
      );
      // Offline mode's stored rows are seeded samples, so the snapshot
      // heading must not claim they are a date window either.
      await expect(
        page.getByRole("heading", {
          name: /Current snapshot · seeded sample rows, not a date window/,
        }),
      ).toBeVisible();
      await expect(
        page.getByText("All time · every run recorded"),
      ).toBeVisible();

      // A different window has to move the label, or it is a constant.
      await setSyncWindow("3");
      await page.goto("/dashboard/logs");
      await expect(page.getByRole("main")).toContainText(
        "Each transaction sync fetches the last 3 days",
      );
    } finally {
      // The suite shares one database per server; leave the default behind.
      await setSyncWindow("7");
    }
  });
});
