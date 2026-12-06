import { readFileSync } from "node:fs";
import { expect, test } from "./support/coverage-fixture";
import { FEATURES, LANDING_CARDS } from "@/lib/features";
import { FAILURE_SCENARIO_COUNT } from "@/lib/emulator/scenario-cents";
import { waitForSoftNavigation } from "./support/navigation";
import { BETA_SENTENCE } from "./support/project-status-copy";

/**
 * The public landing page at `/`: hero + CTAs render, the locality claims are
 * scoped to the mode they hold in, the ReactFlow architecture diagram mounts
 * client-side and its mode toggle re-lights the edges, every feature is one
 * click away in the matrix, and the trademark disclaimer is present.
 *
 * Every NUMBER the page prints is compared against the source it describes
 * (#178) — the emulator's cents table and the shared feature list — because a
 * homepage number is the one claim no reviewer re-derives. The imports are
 * the real modules, so an eighth magic amount or a tenth highlighted feature
 * fails here rather than shipping a wrong homepage.
 */

test.describe("Landing page", () => {
  test("hero renders and the primary CTA reaches the dashboard", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "The local developer dashboard for your PayPal integration",
      }),
    ).toBeVisible();

    // Open-source positioning is explicit.
    await expect(page.getByText("Open source · MIT licensed")).toBeVisible();

    await page.getByRole("link", { name: "Open the dashboard" }).click();
    await waitForSoftNavigation(page, /\/dashboard$/);
  });

  test("feature cards link into the docs", async ({ page }) => {
    await page.goto("/");
    const card = page.getByRole("link", { name: /Failure simulation/ });
    await expect(card).toBeVisible();
    await card.click();
    await waitForSoftNavigation(page, /\/docs\/failure-simulation/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Failure simulation" }),
    ).toBeVisible();
  });

  test("the stats strip's numbers come from the source they describe", async ({
    page,
  }) => {
    await page.goto("/");

    // The scenario count is rendered from the emulator's cents table, so this
    // reads the same table rather than repeating the digit.
    const scenarios = page
      .getByText("failure scenarios on demand")
      .locator("xpath=..");
    await expect(scenarios).toContainText(String(FAILURE_SCENARIO_COUNT));

    // The env-var stat was false in both supported setups: with the recording
    // proxy nothing in the app changes, with direct /api/mock three things do.
    // What holds is the single base URL the diagram already names.
    await expect(
      page.getByText("base URL, from emulator to real PayPal"),
    ).toBeVisible();
    const body = await page.locator("body").innerText();
    expect(body).not.toContain("env var from emulator to sandbox");
  });

  test("the results list names the journey PayPal Emulator actually fires", async ({
    page,
  }) => {
    await page.goto("/");
    // "A subscriber's first quarter" is the journey's name in
    // lib/journey-catalog.ts; "a month of payment life" was never a story.
    await expect(
      page.getByText("survive a subscriber's first quarter", { exact: false }),
    ).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain(
      "a month of payment life",
    );
  });

  test("the architecture diagram renders and the mode toggle swaps the story", async ({
    page,
  }) => {
    await page.goto("/");

    // The diagram is a client-only ReactFlow — nodes appear after hydration.
    const flow = page.locator(".react-flow");
    await expect(flow.getByText("Your app")).toBeVisible();
    await expect(
      flow.getByText("Local emulator", { exact: true }),
    ).toBeVisible();
    await expect(flow.getByText("Webhook relay")).toBeVisible();
    await expect(flow.getByText("Cloudflare tunnel")).toBeVisible();

    // The one PayPal host PayPal Emulator can reach — the diagram names it rather
    // than "PayPal", so a reader can see where the calls go.
    await expect(flow.getByText("api-m.sandbox.paypal.com")).toBeVisible();

    // Offline is the default story — the caption says so, and the offline
    // edges are the animated ones.
    const offlineChip = page.getByRole("button", {
      name: "Offline · no credentials",
    });
    const tunnelChip = page.getByRole("button", {
      name: "Sandbox · tunnel",
    });
    const pollChip = page.getByRole("button", {
      name: "Sandbox · poll mode",
    });
    await expect(offlineChip).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByText("No credentials: the emulator answers"),
    ).toBeVisible();
    await expect(flow.getByText("no credentials → emulator")).toBeVisible();

    // Switching modes changes the rendered caption and edge labels, not just
    // internal state.
    await tunnelChip.click();
    await expect(tunnelChip).toHaveAttribute("aria-pressed", "true");
    await expect(offlineChip).toHaveAttribute("aria-pressed", "false");
    // The caption names the sandbox rather than "real PayPal": #274 removed
    // live mode, so the sandbox is the only PayPal there is (#298).
    await expect(
      page.getByText("the same base URL forwards to PayPal's sandbox"),
    ).toBeVisible();
    await expect(flow.getByText("credentials set → real API")).toBeVisible();
    await expect(flow.getByText("webhook deliveries")).toBeVisible();
    await expect(flow.getByText("no credentials → emulator")).toBeHidden();

    // Poll mode: events are pulled from PayPal directly — no tunnel edge.
    await pollChip.click();
    await expect(pollChip).toHaveAttribute("aria-pressed", "true");
    await expect(tunnelChip).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByText("PayPal Emulator polls PayPal for new webhook events"),
    ).toBeVisible();
    await expect(
      flow.getByText("polled every few seconds: no tunnel"),
    ).toBeVisible();
    await expect(flow.getByText("webhook deliveries")).toBeHidden();
  });

  test("the diagram traces a packet along the selected mode's route", async ({
    page,
  }) => {
    await page.goto("/");
    const flow = page.locator(".react-flow");

    // Pin the mode first — the cycle advances every 9s and would otherwise
    // move the route out from under the count. This project runs with no
    // reduced-motion preference, so packets are mounted.
    await page
      .getByRole("button", { name: "Offline · no credentials" })
      .click();

    const packets = flow.getByTestId(/^rf__packet-/);
    // The offline route: app → proxy → emulator → relay → app.
    await expect(packets).toHaveCount(4);
    // Route emphasis is a static hook on the endpoints, independent of the
    // dot: the emulator is on the offline route, the tunnel is not.
    await expect(
      flow.locator('[data-testid="rf__node-emulator"] [data-on-route="true"]'),
    ).toBeVisible();
    await expect(
      flow.locator('[data-testid="rf__node-tunnel"] [data-on-route]'),
    ).toHaveCount(0);

    // Tunnel mode adds the PayPal → tunnel → relay leg, so five packets.
    await page.getByRole("button", { name: "Sandbox · tunnel" }).click();
    await expect(packets).toHaveCount(5);
    await expect(
      flow.locator('[data-testid="rf__node-tunnel"] [data-on-route="true"]'),
    ).toBeVisible();
    await expect(
      flow.locator('[data-testid="rf__node-emulator"] [data-on-route]'),
    ).toHaveCount(0);

    // Poll mode drops the tunnel leg again: PayPal → relay direct.
    await page.getByRole("button", { name: "Sandbox · poll mode" }).click();
    await expect(packets).toHaveCount(4);
  });

  test("the diagram is a labelled figure described by its caption", async ({
    page,
  }) => {
    await page.goto("/");
    // The diagram is client-only: wait for it before asking for its label.
    await expect(page.locator(".react-flow")).toBeVisible();

    // The label used to sit on a role-less <div>, where assistive tech drops
    // it and no axe rule notices — so the ROLE is what is asserted here, not
    // the attribute. It is a figure rather than an img because React Flow
    // renders a focusable attribution link inside the canvas (see the
    // component for why role="img" is a serious axe violation there).
    const diagram = page.getByRole("figure", {
      name: "Diagram of how PayPal Emulator sits between your app and PayPal",
    });
    await expect(diagram).toBeVisible();

    // …and the per-mode caption is the diagram's description, not a loose
    // paragraph after it. The id comes from useId, which is not a valid CSS
    // identifier, hence the attribute selector.
    const describedBy = await diagram.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const caption = page.locator(`[id="${describedBy}"]`);
    expect(await caption.evaluate((el) => el.tagName)).toBe("FIGCAPTION");
    await expect(caption).toContainText("No credentials: the emulator answers");
  });

  test("security headers are served, and the CSP leaves the diagram working", async ({
    page,
  }) => {
    // The diagram is the strictest client on the page: ReactFlow mounts
    // client-side and sets element styles as it lays the graph out, so if the
    // policy is too tight this is where it shows first.
    const refusals: string[] = [];
    page.on("console", (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text()))
        refusals.push(msg.text());
    });

    const res = await page.goto("/");
    const csp = res?.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    // These servers run the production build, where the dev-only HMR
    // allowance must be gone.
    expect(csp).not.toContain("'unsafe-eval'");

    expect(res?.headers()["x-content-type-options"]).toBe("nosniff");
    expect(res?.headers()["referrer-policy"]).toBe("no-referrer");

    const flow = page.locator(".react-flow");
    await expect(flow.getByText("Your app")).toBeVisible();
    await expect(
      flow.getByText("Local emulator", { exact: true }),
    ).toBeVisible();
    expect(refusals).toEqual([]);
  });

  test("the PayPal trademark disclaimer is present", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByText("Not affiliated with PayPal.", { exact: false }),
    ).toBeVisible();
  });

  // #1361: the header says beta with the shared pill, the footer with the
  // sentence. (The landing page sets its own description; the root one is
  // asserted on the dashboard routes, which inherit it.)
  test("the header carries the Beta pill, and the footer says beta", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("Beta", { exact: true })).toHaveCount(1);
    await expect(
      page.getByRole("navigation").getByText("Beta", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(BETA_SENTENCE)).toBeVisible();
  });

  // The pill does not shrink, and the header has no room for it on a phone:
  // shown there, it made `/` 5px wider than a 390px viewport and 35px wider
  // than a 360px one. The mobile project's Pixel 7 is 412px, so neither width
  // is covered anywhere else.
  for (const width of [360, 390]) {
    test(`does not scroll sideways at ${width}px, and says beta in the footer instead of the header`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      // The diagram is client-only: wait for it, so its width is counted.
      await expect(page.locator(".react-flow")).toBeVisible();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        scrollWidth,
        `/ scrolls sideways at ${width}px`,
      ).toBeLessThanOrEqual(clientWidth);
      await expect(
        page.getByRole("navigation").getByText("Beta", { exact: true }),
      ).toBeHidden();
      await expect(page.getByText(BETA_SENTENCE)).toBeVisible();
    });
  }

  // #1026: the hero says why PayPal's sandbox alone falls short, in PayPal's
  // own two documented simulator limits, and links the page that says so.
  test("the hero names the webhook simulator's two limits and links PayPal's page", async ({
    page,
  }) => {
    await page.goto("/");
    const hero = page.locator("section").first();
    await expect(hero).toContainText(
      "only posts to a listener it can reach on HTTPS port 443",
    );
    await expect(hero).toContainText(
      "its events cannot be resent, and cannot be verified through PayPal's verify-webhook-signature endpoint",
    );
    await expect(
      hero.getByRole("link", { name: "webhook simulator" }),
    ).toHaveAttribute(
      "href",
      "https://developer.paypal.com/api/rest/webhooks/simulator",
    );
  });

  // The narrated feature tour (#1436): it waits to be pressed, plays with
  // sound, and its captions file loads, parses and, in Chromium, shows
  // without being asked for. jsdom cannot see a track load, and a file the
  // proxy or the CSP refused would leave the track empty, so this is the
  // browser's word on it. Nothing plays: the track loads with the page, the
  // video does not.
  test("the feature tour waits to be pressed and shows its captions", async ({
    page,
  }) => {
    await page.goto("/");
    const tour = page.getByRole("figure").filter({
      has: page.getByLabel("PayPal Emulator feature tour"),
    });
    const video = tour.locator("video");
    await expect(video).toHaveJSProperty("paused", true);
    await expect(video).toHaveJSProperty("muted", false);
    // The track loads after the document does, so poll for it. Every cue in
    // the file must parse: a malformed one is dropped silently.
    const cuesInFile =
      readFileSync("public/videos/explainer-feature-tour.vtt", "utf8").split(
        " --> ",
      ).length - 1;
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) => {
          const track = v.textTracks[0];
          return track
            ? { mode: track.mode, cues: track.cues?.length ?? 0 }
            : null;
        }),
      )
      .toEqual({ mode: "showing", cues: cuesInFile });
  });
});

/**
 * The reduced-motion half of the diagram's #523 behaviour. SMIL packet
 * travel answers to no media query, so the only enforceable gate is that the
 * packet element is never mounted — asserted directly, not through a pixel
 * or a computed style. The autoplay offer goes with it: a control whose only
 * output is motion the visitor already declined is not shown. What stays is
 * the static reading of the route — lit wires, endpoint emphasis, and a mode
 * toggle that still works, because selection is the authority, not motion.
 */
test.describe("Landing page diagram under reduced motion", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("nothing travels, and the route still reads statically", async ({
    page,
  }) => {
    await page.goto("/");
    const flow = page.locator(".react-flow");
    await expect(flow.getByText("Your app")).toBeVisible();

    await expect(flow.getByTestId(/^rf__packet-/)).toHaveCount(0);
    await expect(page.locator(".animate-tab-progress")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Auto-cycle" })).toHaveCount(
      0,
    );

    // The offline route still reads: its four wires keep the animated-class
    // dashes (suppressed to a static pattern under reduce, proven in
    // e2e/visual.spec.ts), and the endpoints keep their emphasis hook.
    await expect(flow.locator(".react-flow__edge.animated")).toHaveCount(4);
    await expect(
      flow.locator('[data-testid="rf__node-emulator"] [data-on-route="true"]'),
    ).toBeVisible();
    await expect(
      flow.locator('[data-testid="rf__node-paypal"] [data-on-route]'),
    ).toHaveCount(0);

    // Picking a mode still re-lights the story — selection, not animation,
    // is the authority.
    await page.getByRole("button", { name: "Sandbox · poll mode" }).click();
    await expect(
      flow.getByText("polled every few seconds: no tunnel"),
    ).toBeVisible();
    await expect(flow.locator(".react-flow__edge.animated")).toHaveCount(4);
    await expect(flow.getByTestId(/^rf__packet-/)).toHaveCount(0);
  });
});

/**
 * React Flow 13 follows the visitor's system color scheme: its stylesheet
 * sets `color-scheme: light dark` and paints the canvas with `light-dark()`,
 * whose light side is transparent. The page around the diagram is dark in
 * CSS whatever the scheme, so a light-scheme visitor must still get the dark
 * canvas, and only `forceColorMode="dark"` in
 * components/landing/flow-diagram-inner.tsx guarantees it. The scheme is
 * pinned here rather than inherited from the project, so the case holds
 * whatever the project default becomes. rgb(20, 20, 20) is React Flow's dark
 * `--xy-background-color-default`, #141414.
 */
test.describe("Landing page diagram under a light system color scheme", () => {
  test.use({ colorScheme: "light" });

  test("the canvas stays dark", async ({ page }) => {
    await page.goto("/");
    expect(
      await page.evaluate(
        () => window.matchMedia("(prefers-color-scheme: light)").matches,
      ),
    ).toBe(true);

    const flow = page.locator(".react-flow");
    await expect(flow.getByText("Your app")).toBeVisible();
    await expect(flow).toContainClass("dark");
    await expect(flow).toHaveCSS("color-scheme", "dark");
    await expect(flow.locator(".react-flow__background")).toHaveCSS(
      "background-color",
      "rgb(20, 20, 20)",
    );
  });
});

/**
 * Issue #2. The stats strip used to read "100% local — data stays on your
 * machine", which is only true of offline mode: sandbox sends API data to
 * PayPal, the tunnel routes webhook traffic through Cloudflare, and
 * poll mode calls PayPal on an interval. The absence of the old claim is
 * asserted as well as the presence of the new one — a regression here is
 * someone re-adding a sentence, not deleting one.
 */
test.describe("Landing page locality claims", () => {
  test("the unconditional local claim is gone", async ({ page }) => {
    await page.goto("/");
    const body = await page.locator("body").innerText();
    expect(body).not.toContain("data stays on your machine");
    expect(body).not.toContain("100% local");
  });

  test("what leaves your machine is stated per mode", async ({ page }) => {
    await page.goto("/");

    // The replacement stat claims only what holds in every mode.
    await expect(page.getByText("local database, in every mode")).toBeVisible();

    await expect(
      page.getByRole("heading", { name: "What leaves your machine" }),
    ).toBeVisible();

    for (const claim of [
      // #298 spelled out the one exception rather than claiming no call ever
      // reaches PayPal: saving a sandbox app verifies the pair. The shorter
      // sentence this replaced is in the absent list below.
      "No PayPal account, and no call from the dashboard",
      "Saving a sandbox app is the one exception",
      "Your API calls go to PayPal",
      // Poll mode is qualified now: it needs the sandbox target (#298).
      "Poll mode, which needs this target, calls PayPal on an interval",
      "Webhook traffic reaches you through a Cloudflare tunnel",
      "The database is a local SQLite file",
      // Issue #171 put the client id and secret in .paypal-emulator/state.json next to
      // the .env.local pair, so ".env.local" alone was already a false claim.
      // Phase 2 (#274) removed the env pair outright, which makes the state
      // file the ONLY place a credential lives — so the page now names it,
      // and the two-places wording it replaced ("credentials stay on your
      // machine … PayPal Emulator's data dir for saved profiles") is what would read
      // as drift today.
      "your sandbox credentials live in .paypal-emulator/state.json",
      "plaintext, 0600, on your machine only",
      "There is no .env.local credential path",
    ]) {
      await expect(page.getByText(claim, { exact: false })).toBeVisible();
    }

    // The superseded wordings, asserted absent: the drift this test guards
    // against is someone restoring a shorter, wrong sentence.
    const body = await page.locator("body").innerText();
    expect(body).not.toContain("stay in your .env.local");
    expect(body).not.toContain("PayPal Emulator's data dir for saved profiles");
    expect(body).not.toContain("No PayPal account and no calls to PayPal");

    // The detail lives with the mode documentation, one click away.
    await page.getByRole("link", { name: "Modes, in detail" }).click();
    await waitForSoftNavigation(page, /\/docs\/modes$/);
    await expect(
      page.getByRole("heading", { level: 2, name: "What leaves your machine" }),
    ).toBeVisible();
  });

  test("offline-only claims stay scoped to offline", async ({ page }) => {
    await page.goto("/");
    // The hero's offline claim is the one place "fully offline" belongs, and
    // it is qualified by "with no PayPal account" in the same breath.
    await expect(
      page.getByText("fully offline, with no PayPal account"),
    ).toBeVisible();
  });
});

/**
 * Issue #8. The grid stays the curated subset; everything PayPal Emulator ships is one
 * click away in the matrix. Both surfaces render from `lib/features.ts`, and
 * that is what makes the "one click" claim hold as features are added — so
 * the test asserts against the list rather than a copy of it, and no number
 * of cards is written down anywhere (#178).
 */
test.describe("Landing page feature inventory", () => {
  test("the grid renders exactly the shared list's highlights", async ({
    page,
  }) => {
    await page.goto("/");
    expect(LANDING_CARDS.length).toBeGreaterThan(0);
    for (const card of LANDING_CARDS) {
      const link = page.getByRole("link", {
        name: new RegExp(escapeRe(card.title)),
      });
      await expect(link).toBeVisible();
      // A card whose title is right and whose href is wrong used to pass:
      // the loop only checked the title (#178).
      await expect(link).toHaveAttribute("href", card.href);
    }
  });

  test("every feature is one click from the feature section", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "View all features" }).click();
    await waitForSoftNavigation(page, /\/docs\/features$/);

    // The page's own sentence counts the cards from the same list, so the
    // prose cannot drift from the grid ("nine cards", once a tenth existed).
    await expect(
      page.getByText(`The landing page shows ${LANDING_CARDS.length} cards`),
    ).toBeVisible();

    const article = page.locator("article");
    for (const feature of FEATURES) {
      await expect(
        article.getByRole("cell", { name: feature.title, exact: true }),
      ).toBeVisible();
    }
  });
});

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
