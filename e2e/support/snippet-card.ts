import type { Locator, Page } from "@playwright/test";

/**
 * One snippet card (components/ui/snippet-card.tsx), found by the file label
 * it shows, shared by e2e/connect-accounts.spec.ts and
 * e2e/sandbox-mode.spec.ts (#1016).
 *
 * The card is the innermost element holding both its label and its `<pre>`:
 * `.last()` over the matching divs picks it, because ancestors come before
 * descendants in document order. Matching on the label alone stops at the
 * label's own row, which holds the Copy button but not the code. If the
 * card's markup changes, this is the one place to follow it.
 */
export function snippetCard(page: Page, label: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByText(label, { exact: true }) })
    .filter({ has: page.locator("pre") })
    .last();
}

/**
 * The first uncommented `PAYPAL_API_BASE=` value in the card labelled
 * `label`, or "" when it has none. A commented line, such as step 3's
 * direct-to-PayPal alternative, is not a value the card hands out.
 */
export async function envBase(page: Page, label: string): Promise<string> {
  const text = await snippetCard(page, label).locator("pre").innerText();
  return /^PAYPAL_API_BASE=(\S+)$/m.exec(text)?.[1] ?? "";
}
