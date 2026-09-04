import { expect, test } from "./support/coverage-fixture";
import { FEATURES, LANDING_CARDS } from "@/lib/features";

/**
 * The public landing page at `/`: hero + CTAs render, the locality claims are
 * scoped to the mode they hold in, the ReactFlow architecture diagram mounts
 * client-side and its mode toggle re-lights the edges, every feature is one
 * click away in the matrix, and the trademark disclaimer is present.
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

    await page.getByRole("link", { name: "Open the dashboard →" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test("feature cards link into the docs", async ({ page }) => {
    await page.goto("/");
    const card = page.getByRole("link", { name: /Failure simulation/ });
    await expect(card).toBeVisible();
    await card.click();
    await expect(page).toHaveURL(/\/docs\/failure-simulation/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Failure simulation" }),
    ).toBeVisible();
  });

  test("the architecture diagram renders and the mode toggle swaps the story", async ({
    page,
  }) => {
    await page.goto("/");

    // The diagram is a client-only ReactFlow — nodes appear after hydration.
    const flow = page.locator(".react-flow");
    await expect(flow.getByText("Your app")).toBeVisible();
    await expect(flow.getByText("PayPal emulator")).toBeVisible();
    await expect(flow.getByText("Webhook relay")).toBeVisible();
    await expect(flow.getByText("Cloudflare tunnel")).toBeVisible();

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
    await expect(
      page.getByText("the same base URL forwards to real PayPal"),
    ).toBeVisible();
    await expect(flow.getByText("credentials set → real API")).toBeVisible();
    await expect(flow.getByText("webhook deliveries")).toBeVisible();
    await expect(flow.getByText("no credentials → emulator")).toBeHidden();

    // Poll mode: events are pulled from PayPal directly — no tunnel edge.
    await pollChip.click();
    await expect(pollChip).toHaveAttribute("aria-pressed", "true");
    await expect(tunnelChip).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByText("Studio polls PayPal for new webhook events"),
    ).toBeVisible();
    await expect(
      flow.getByText("polled every few seconds — no tunnel"),
    ).toBeVisible();
    await expect(flow.getByText("webhook deliveries")).toBeHidden();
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
    await expect(flow.getByText("PayPal emulator")).toBeVisible();
    expect(refusals).toEqual([]);
  });

  test("the PayPal trademark disclaimer is present", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByText("Not affiliated with PayPal.", { exact: false }),
    ).toBeVisible();
  });
});

/**
 * Issue #2. The stats strip used to read "100% local — data stays on your
 * machine", which is only true of offline mode: sandbox and live send API
 * data to PayPal, the tunnel routes webhook traffic through Cloudflare, and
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
      "No PayPal account and no calls to PayPal",
      "Your API calls go to PayPal",
      "Poll mode calls PayPal on an interval",
      "Webhook traffic reaches you through a Cloudflare tunnel",
      "The database is a local SQLite file",
      // Issue #171: saved credential profiles put a client id and secret in
      // .studio/state.json, so ".env.local" alone was a false claim.
      "credentials stay on your machine",
      "Studio's data dir for saved profiles",
    ]) {
      await expect(page.getByText(claim, { exact: false })).toBeVisible();
    }

    // The superseded wording, asserted absent: the drift this test guards
    // against is someone restoring the shorter, wrong sentence.
    expect(await page.locator("body").innerText()).not.toContain(
      "stay in your .env.local",
    );

    // The detail lives with the mode documentation, one click away.
    await page.getByRole("link", { name: "Modes, in detail →" }).click();
    await expect(page).toHaveURL(/\/docs\/modes$/);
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
 * Issue #8. The grid stays a curated nine; everything Studio ships is one
 * click away in the matrix. Both surfaces render from `lib/features.ts`, and
 * that is what makes the "one click" claim hold as features are added — so
 * the test asserts against the list rather than a copy of it.
 */
test.describe("Landing page feature inventory", () => {
  test("the grid renders exactly the shared list's highlights", async ({
    page,
  }) => {
    await page.goto("/");
    expect(LANDING_CARDS.length).toBeGreaterThan(0);
    for (const card of LANDING_CARDS) {
      await expect(
        page.getByRole("link", { name: new RegExp(escapeRe(card.title)) }),
      ).toBeVisible();
    }
  });

  test("every feature is one click from the feature section", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "View all features →" }).click();
    await expect(page).toHaveURL(/\/docs\/features$/);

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
