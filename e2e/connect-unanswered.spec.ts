import { test, expect } from "./support/coverage-fixture";

/**
 * Connect's "Fire PAYMENT.CAPTURE.COMPLETED at my handler" (#1248) on the
 * server whose forward target is set in its environment to a port nothing
 * binds (DEAD_FORWARD_URL, the "destructive" project): the delivery is
 * stored, nobody answers, and the result says so in words with the
 * transport's detail and a link to the stored event, never "HTTP 0".
 */
test("a fire nobody answers is reported in words, with the link", async ({
  page,
}) => {
  await page.goto("/dashboard/connect");
  const tab = page
    .getByRole("tablist", { name: "Connect steps" })
    .getByRole("tab", { name: "2. Receive webhooks" });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const step = page.getByRole("tabpanel", {
    name: "2. Receive webhooks",
    exact: true,
  });

  await step
    .getByRole("button", {
      name: "Fire PAYMENT.CAPTURE.COMPLETED at my handler",
    })
    .click();
  const result = step.getByTestId("fire-result");
  await expect(result).toContainText(
    "Your app did not answer that delivery. Check that it is running at your forward target, then send again.",
    { timeout: 15_000 },
  );
  await expect(result).toContainText("The transport reported:");
  await expect(result).not.toContainText("HTTP");
  await expect(step.getByRole("alert")).toHaveCount(0);

  await result.getByRole("link", { name: "Open the delivery" }).click();
  const drawer = page.getByRole("dialog", { name: /Webhook event/ });
  await expect(drawer).toContainText("PAYMENT.CAPTURE.COMPLETED");
});
