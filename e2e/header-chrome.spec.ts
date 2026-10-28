import { test, expect } from "./support/coverage-fixture";

/**
 * The header toolbar's two measured defects (#94).
 *
 * 1. The tunnel chip used to paint the amber "Connecting…" for one round-trip
 *    on every navigation: the mount-time status restore shared a
 *    `startTransition` with the user-initiated start, so `isPending` — the
 *    flag that means "a relay I asked for is coming up" — was true while
 *    nothing was starting at all. This server has no relay running and no
 *    cloudflared binary, so any "Connecting…" here is that lie.
 *
 * 2. Four requests per navigation for the toolbar alone (sync-status,
 *    forward-target, getTunnelStatus, getPollingStatus). All four values now
 *    arrive with the server render, and the SSE stream is the one update
 *    channel, so a navigation should cost none of them.
 */

declare global {
  interface Window {
    /** Every label the header's chips rendered, oldest first. */
    __chipLabels?: string[];
  }
}

// Settings is the bare URL on purpose: the toolbar is the same on every
// route, and a header spec naming a `?tab=` would be asserting about the tabs
// instead. The bare URL resolving to the default tab is
// e2e/settings-tabs.spec.ts.
const ROUTES = [
  "/dashboard",
  "/dashboard/webhooks",
  "/dashboard/settings",
  "/dashboard/health",
];

/** The relay control in its resting state. */
const IDLE_LABEL = "Enable tunnel";

/** What the chip says while a start/stop the user asked for is in flight. */
const PENDING = /Connecting…|Stopping…|Syncing data…/;

test.describe("Header chrome", () => {
  test("no chip claims a relay is connecting when none is starting", async ({
    page,
  }) => {
    // Sampling after the fact would miss it: the wrong label lasted exactly
    // one round-trip. So record every label the chips render, from the first
    // paint through hydration, and assert on the whole history.
    await page.addInitScript(() => {
      window.__chipLabels = [];
      const record = () => {
        for (const el of document.querySelectorAll("header button")) {
          const label = el.textContent?.trim();
          if (label) window.__chipLabels?.push(label);
        }
      };
      new MutationObserver(record).observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    });

    for (const route of ROUTES) {
      await page.goto(route);
      // Hydration is done once the idle control is interactive — everything
      // React was going to render on the way there is already recorded.
      await expect(
        page.getByRole("button", { name: IDLE_LABEL }),
      ).toBeEnabled();
      // The observer records asynchronously, so wait for the resting label to
      // BE in the history rather than for half a second and a hope. This is
      // also what guards the guard: an empty history would satisfy the
      // PENDING filter below for the wrong reason.
      await expect
        .poll(
          () =>
            page.evaluate(
              (idle) => !!window.__chipLabels?.some((l) => l.includes(idle)),
              IDLE_LABEL,
            ),
          { message: route },
        )
        .toBe(true);

      const labels = (await page.evaluate(() => window.__chipLabels)) ?? [];
      expect(
        labels.filter((l) => PENDING.test(l)),
        route,
      ).toEqual([]);
    }
  });

  test("a navigation costs no header status requests", async ({ page }) => {
    const statusRequests: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      // Server actions (getTunnelStatus / getPollingStatus) POST to the page's
      // own URL and are identified by this header, not by their path.
      if (req.headers()["next-action"]) statusRequests.push(`action ${path}`);
      else if (
        path === "/api/paypal-emulator/sync-status" ||
        path === "/api/health/forward-target"
      )
        statusRequests.push(path);
    });
    // Installed before the first load so a mount effect that defers its
    // request behind a timer runs on the fake clock, and the window below is
    // crossed without waiting it out for real (#535).
    await page.clock.install();

    for (const route of ROUTES) {
      await page.goto(route);
      await expect(
        page.getByRole("button", { name: IDLE_LABEL }),
      ).toBeEnabled();
      // The chip above is server-rendered enabled, so it passes before React
      // has run anything. The search trigger only reads
      // `data-hydrated="true"` after its own subscription, itself a mount
      // effect, has run (lib/use-command-shortcut), so every route's
      // hydration commit has run its mount effects before the next `goto`
      // can cut it off.
      await expect(
        page.getByRole("button", { name: /Search/ }),
      ).toHaveAttribute("data-hydrated", "true");
    }
    // The clock jump fires any timer a mount effect on the last route set.
    // It stops well short of the header's slow refresh ticks (30s and 60s),
    // which are not mount effects.
    await page.clock.fastForward(1_500);

    // Zero, not "at most one": this server has no PAYPAL_EMULATOR_FORWARD_URL, so even
    // the reachability probe — the one value a server render cannot supply —
    // has nothing to dial. A server with a forward target configured pays
    // exactly one request for it (components/layout/header.tsx).
    expect(statusRequests).toEqual([]);
  });

  test("the sync chip is right in the server-rendered HTML", async ({
    page,
  }) => {
    // The proof that the chip's state really is server-passed rather than
    // fetched: it is in the markup before any script runs.
    //
    // The closing tag is part of the assertion, and has to be. A bare
    // "Sample data" was chip-specific while the chip said "Mock data", but
    // two other places on this page say it too: the offline strip below the
    // header ("Sample data is loaded…", app/dashboard/layout.tsx:85) and,
    // once a seed load has been recorded, the Overview's scope line
    // ("Revenue & payments: Sample data · loaded just now") — each once in
    // the DOM and again in the RSC payload. So the count is state-dependent:
    // measured 3 occurrences on a cold data dir and 5 on a warm one, and
    // exactly 1 of them is ever the chip. The bare substring therefore
    // passes with the chip gone, which is the one thing this test exists to
    // catch (#186).
    const res = await page.goto("/dashboard");
    const html = (await res?.text()) ?? "";
    expect(html).toContain("Sample data</button>");
    // And the header carries no heading of its own any more (#94) — every
    // page renders its own <h1> 60px below.
    expect(html).not.toContain('<h1 class="truncate');
  });
});
