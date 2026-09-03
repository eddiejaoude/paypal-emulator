import { test, expect } from "@playwright/test";

/**
 * The public landing page at `/`: hero + CTAs render, the ReactFlow
 * architecture diagram mounts client-side and its mode toggle re-lights the
 * edges, and the trademark disclaimer is present.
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
