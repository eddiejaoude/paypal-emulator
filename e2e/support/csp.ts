import type { Page } from "@playwright/test";

/**
 * How a spec watches the Content Security Policy that proxy.ts enforces
 * (#870, #1170), shared by e2e/csp.spec.ts and e2e/login-consent.spec.ts.
 */

/** Every console line Chromium writes when the policy refuses something. */
export function collectRefusals(page: Page): string[] {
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
export async function expectHydrated(page: Page): Promise<void> {
  await page.waitForFunction(() => "next" in window);
}
