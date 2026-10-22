import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { TargetIndicator } from "@/components/dashboard/target-indicator";

/**
 * The URL the target card on Test Lab, API Explorer and Workflows tells a
 * developer to point their own app at (#1044). It used to be the emulator's
 * direct route, which answers without recording, so an app that followed the
 * card left API Requests and Journeys empty. It is now the recording proxy the
 * page passes in, the PAYPAL_API_BASE Connect shows. That the pages pass
 * getProxyBaseUrl() is the e2e's to prove (e2e/sandbox.spec.ts); this file
 * holds the card's own sentence to the value it is given.
 */

afterEach(cleanup);

describe("TargetIndicator", () => {
  it.each([
    "http://localhost:2999/api/paypal",
    // Another port, as a Studio started with STUDIO_MOCK_URL hands out.
    "http://127.0.0.1:4123/api/paypal",
  ])(
    "on the emulator, names %s as the only base URL, and no emulator route",
    (proxyUrl) => {
      render(
        <TargetIndicator target="emulator" proxyUrl={proxyUrl} testId="t" />,
      );
      const region = screen.getByRole("region", { name: "Action target" });
      const urls = [...region.querySelectorAll("code")].map(
        (code) => code.textContent,
      );
      expect(urls).toEqual([proxyUrl]);
      expect(region.textContent).not.toContain("/api/mock");
      expect(region.textContent).toContain("recorded on API Requests");
      expect(
        within(region)
          .getByRole("link", { name: "Connect" })
          .getAttribute("href"),
      ).toBe("/dashboard/connect");
    },
  );
});
