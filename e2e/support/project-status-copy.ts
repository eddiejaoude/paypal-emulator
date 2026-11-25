import { expect, type Page } from "@playwright/test";

/**
 * The line every dashboard route ends `<main>` with (#1361). Spelled out
 * here rather than imported from lib/project-status-copy.ts, so a change to
 * the product's copy fails the suite instead of moving the assertion with it.
 */
export const NOT_A_PAYPAL_PROJECT = "This is not a PayPal project.";

/**
 * The line is in `<main>` exactly once, it is `<main>`'s last child (so it
 * follows whatever the page renders, however long), and scrolling to it puts
 * it on screen. Shared by the desktop route walk in e2e/dashboard.spec.ts and
 * the phone walk in e2e/mobile-shell.spec.ts.
 */
export async function expectNotAPayPalProjectAtEndOfMain(
  page: Page,
  route: string,
): Promise<void> {
  const notice = page
    .getByRole("main")
    .getByText(NOT_A_PAYPAL_PROJECT, { exact: true });
  await expect(notice, `${route} says it is not a PayPal project`).toHaveCount(
    1,
  );
  const last = await notice.evaluate(
    (el) =>
      el.parentElement?.tagName === "MAIN" &&
      el.parentElement.lastElementChild === el,
  );
  expect(last, `${route}: the line is the last child of <main>`).toBe(true);
  await notice.scrollIntoViewIfNeeded();
  await expect(notice).toBeInViewport();
}
