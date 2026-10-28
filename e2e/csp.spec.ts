import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";

/**
 * The Content Security Policy as the browser enforces it (#870).
 *
 * PayPal Emulator renders internet-supplied strings: webhook bodies and the
 * headers they arrived with. React escapes them today, and the policy is
 * what still stops a stored payload from running if a rendering path ever
 * regresses. So the regression is staged for real: a delivery is stored
 * through the webhook route with an inline script and an inline event
 * handler in its body, and the test-only probe page renders that body as
 * markup (app/paypal-emulator-csp-probe/page.tsx). Neither may run, the
 * browser has to say why, and the page's own scripts, which carry the
 * per-request nonce, still have to.
 *
 * The rest of the suite proves the policy breaks nothing it covers; the
 * route loop below pins the surfaces that render stored payloads, plus the
 * docs pages that lost static rendering to the nonce.
 *
 * One delivery for the whole file, signed with PayPal Emulator's documented
 * offline HMAC like any local delivery a developer's tools send, so the row
 * it adds to this server's shared feed looks like every other local one.
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/** What the hostile payload would set if it ran. */
type ProbeWindow = Window & {
  __paypalEmulatorCspScript?: number;
  __paypalEmulatorCspHandler?: number;
};

const HOSTILE_NOTE =
  "<script>window.__paypalEmulatorCspScript = 1</script>" +
  "<img src='/paypal-emulator-csp-probe-missing.png' alt='' " +
  "onerror='window.__paypalEmulatorCspHandler = 1'>";

/** PayPal Emulator's documented offline scheme, reimplemented the way a user would. */
function sign(id: string, time: string, rawBody: string): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${id}|${time}|${bodyHash}`)
    .digest("hex");
}

/** Stores a local delivery whose body carries HOSTILE_NOTE; returns its id. */
async function storeHostileDelivery(
  request: APIRequestContext,
): Promise<string> {
  const id = `e2e-csp-${Date.now()}`;
  const rawBody = JSON.stringify({
    id: `WH-${id}`,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: {
      id: "CAP-CSP870",
      status: "COMPLETED",
      amount: { value: "10.00", currency_code: "USD" },
      note_to_payer: HOSTILE_NOTE,
    },
  });
  const time = new Date().toISOString();
  const res = await request.post(ROUTE, {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": id,
      "paypal-transmission-time": time,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": sign(id, time, rawBody),
    },
    data: rawBody,
  });
  expect(res.status()).toBe(200);
  return id;
}

/** Every console line Chromium writes when the policy refuses something. */
function collectRefusals(page: Page): string[] {
  const refusals: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy/i.test(msg.text())) refusals.push(msg.text());
  });
  return refusals;
}

/**
 * The page's own bundle ran: Next's bootstrap sets `window.next` on
 * hydration, and its scripts only run if they carry the nonce.
 */
async function expectHydrated(page: Page): Promise<void> {
  await page.waitForFunction(() => "next" in window);
}

function directives(policy: string): Map<string, string> {
  return new Map(
    policy
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name = "", ...values] = part.split(/\s+/);
        return [name, values.join(" ")] as const;
      }),
  );
}

function nonceOf(policy: string): string {
  const nonce = /'nonce-([^']+)'/.exec(
    directives(policy).get("script-src") ?? "",
  )?.[1];
  expect(nonce, `no nonce in ${policy}`).toBeTruthy();
  return nonce ?? "";
}

test.describe("Content Security Policy", () => {
  let hostileId = "";

  test.beforeAll(async ({ request }) => {
    // The offline seed runs on the first dashboard render and resets the
    // event store; let it run before the delivery is stored.
    expect((await request.get("/dashboard")).ok()).toBe(true);
    hostileId = await storeHostileDelivery(request);
  });

  test("a stored payload rendered as markup does not run, and the browser says why", async ({
    page,
  }) => {
    const refusals = collectRefusals(page);

    await page.goto(`/paypal-emulator-csp-probe?event=${hostileId}`);
    // The payload is in the DOM as markup, not as text: the regression is real.
    const payload = page.getByTestId("unescaped-payload");
    await expect(payload.locator("script")).toHaveCount(1);
    await expect(payload.locator("img")).toHaveCount(1);
    await expectHydrated(page);

    // Settled once each of the two has either been refused or run: the
    // script is parsed with the page, the handler waits for the image's 404.
    const ran = () =>
      page.evaluate(() => {
        const w = window as ProbeWindow;
        return {
          script: w.__paypalEmulatorCspScript ?? null,
          handler: w.__paypalEmulatorCspHandler ?? null,
        };
      });
    await expect
      .poll(async () => {
        const { script, handler } = await ran();
        return refusals.length + (script ?? 0) + (handler ?? 0);
      })
      .toBeGreaterThanOrEqual(2);

    expect(await ran()).toEqual({ script: null, handler: null });
    expect(refusals.join("\n")).toMatch(/inline script/i);
    expect(refusals.join("\n")).toMatch(/inline event handler/i);
  });

  test("the drawer shows the same payload as text, with nothing refused", async ({
    page,
  }) => {
    const refusals = collectRefusals(page);

    await page.goto(`/dashboard/webhooks?event=${hostileId}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // Escaped: the markup is shown as characters, never parsed.
    await expect(dialog).toContainText("__paypalEmulatorCspScript");
    await expect(dialog.locator("script")).toHaveCount(0);
    await expectHydrated(page);
    expect(refusals).toEqual([]);
  });

  test("a production page carries a nonce-only script policy and the header set", async ({
    request,
  }) => {
    const res = await request.get("/");
    const policy = res.headers()["content-security-policy"] ?? "";
    const csp = directives(policy);

    const scriptSrc = csp.get("script-src") ?? "";
    expect(scriptSrc).toMatch(/'nonce-[^']+'/);
    expect(scriptSrc).toContain("'strict-dynamic'");
    // These servers run `next build`, where neither allowance may survive.
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(csp.get("object-src")).toBe("'none'");

    expect(res.headers()["permissions-policy"]).toBe(
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
    expect(res.headers()["x-content-type-options"]).toBe("nosniff");
    expect(res.headers()["referrer-policy"]).toBe("no-referrer");
  });

  test("every script Next writes into the page carries this response's nonce", async ({
    request,
  }) => {
    const first = await request.get("/docs");
    const second = await request.get("/docs");
    const nonce = nonceOf(first.headers()["content-security-policy"] ?? "");
    // A nonce an attacker could learn from one response must be useless on
    // the next.
    expect(nonceOf(second.headers()["content-security-policy"] ?? "")).not.toBe(
      nonce,
    );

    const html = await first.text();
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) {
      expect(tag, "a script without this response's nonce").toContain(
        `nonce="${nonce}"`,
      );
    }
  });

  test("static assets keep nosniff and the browser policy", async ({
    request,
  }) => {
    const html = await (await request.get("/")).text();
    const chunk = /<script[^>]+src="(\/_next\/static\/[^"]+\.js)"/.exec(
      html,
    )?.[1];
    expect(chunk, "no _next/static script on the landing page").toBeTruthy();

    const res = await request.get(chunk ?? "");
    expect(res.status()).toBe(200);
    expect(res.headers()["x-content-type-options"]).toBe("nosniff");
    expect(res.headers()["permissions-policy"]).toBeTruthy();
  });

  // The surfaces that put stored or upstream text on screen, and the docs,
  // which the nonce moved from static to per-request rendering.
  for (const route of [
    "/",
    "/docs",
    "/docs/webhooks",
    "/dashboard/webhooks",
    "/dashboard/explorer",
    "/dashboard/requests",
  ]) {
    test(`${route} hydrates with nothing refused`, async ({ page }) => {
      const refusals = collectRefusals(page);
      const res = await page.goto(route);
      expect(res?.status()).toBe(200);
      await expectHydrated(page);
      expect(refusals).toEqual([]);
    });
  }
});
