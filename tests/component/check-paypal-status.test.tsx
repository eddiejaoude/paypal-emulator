/**
 * `CheckPayPalStatusButton` (components/dashboard/check-paypal-status.tsx,
 * #1192): one Server Action call per press and none before it, and a polite
 * status line that names what PayPal reported. The action is mocked, and
 * `fetch` is stubbed so a render that reached the network would be caught.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { CheckPayPalStatusButton } from "@/components/dashboard/check-paypal-status";
import {
  checkPayPalSandboxStatus,
  type PayPalStatusCheck,
} from "@/app/actions/paypal-status";
import { fmtTimeWithSeconds } from "@/lib/format";
import type { PayPalStatusReport } from "@/lib/paypal-status";

vi.mock("@/app/actions/paypal-status", () => ({
  checkPayPalSandboxStatus: vi.fn(),
}));

const check = vi.mocked(checkPayPalSandboxStatus);
const CHECKED_AT = "2026-10-29T12:34:56.000Z";
const AT = fmtTimeWithSeconds(CHECKED_AT);
const fetchSpy = vi.fn();

beforeEach(() => {
  check.mockReset();
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const result = () => screen.getByRole("status");

async function press(report: PayPalStatusReport) {
  check.mockResolvedValueOnce({ success: true, report });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Check PayPal status" }));
}

/**
 * What the status line says once the check has answered. The answer and the
 * end of pending are one transition commit, and outside act React renders a
 * transition in 5 ms Scheduler slices. A click resolves after a zero-delay
 * timer, which on an idle machine fires after that commit; under load a
 * slice runs out, the render yields, the timer fires first, and a line read
 * straight after the click is still empty (#1510). So wait for it to fill.
 * It reads only the first answer of a render: the component never clears the
 * status line, so after a second press it would return the earlier answer at
 * once.
 */
function answer(): Promise<string> {
  return waitFor(() => {
    const text = result().textContent ?? "";
    expect(text).not.toBe("");
    return text;
  });
}

describe("Check PayPal status", () => {
  it("asks nothing on render, and its result region is already on the page", () => {
    render(<CheckPayPalStatusButton />);
    expect(check).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result().textContent).toBe("");
  });

  it("says the sandbox is operational, with the time it checked", async () => {
    render(<CheckPayPalStatusButton />);
    await press({ state: "operational", problems: [], checkedAt: CHECKED_AT });
    expect(check).toHaveBeenCalledOnce();
    expect(await answer()).toBe(
      `PayPal reports the sandbox as operational (checked at ${AT}). The problem is more likely this machine's network or the request.`,
    );
  });

  it("names every problem PayPal reports", async () => {
    render(<CheckPayPalStatusButton />);
    await press({
      state: "problem",
      problems: [
        { name: "REST APIs", status: "Degraded Performance" },
        { name: "Webhooks", status: "Major Outage" },
      ],
      checkedAt: CHECKED_AT,
    });
    expect(await answer()).toBe(
      `PayPal reports a sandbox problem: REST APIs: Degraded Performance, Webhooks: Major Outage (checked at ${AT}). Retry later, or switch the API target to the local emulator or a cassette to keep working.`,
    );
  });

  it("boundary: counts the problems past the tenth rather than listing them", async () => {
    render(<CheckPayPalStatusButton />);
    await press({
      state: "problem",
      problems: Array.from({ length: 12 }, (_, i) => ({
        name: `C${i + 1}`,
        status: "Major Outage",
      })),
      checkedAt: CHECKED_AT,
    });
    const line = await answer();
    expect(line).toContain("C10: Major Outage, and 2 more (checked at");
    expect(line).not.toContain("C11");
  });

  it("boundary: an unreadable feed sends the developer to the page", async () => {
    render(<CheckPayPalStatusButton />);
    await press({ state: "unknown", problems: [], checkedAt: CHECKED_AT });
    expect(await answer()).toContain(
      "PayPal Emulator could not read PayPal's status page. Open it to check.",
    );
    expect(
      screen
        .getByRole("link", {
          name: "PayPal sandbox status (opens in a new tab)",
        })
        .getAttribute("href"),
    ).toBe("https://www.paypal-status.com/product/sandbox");
  });

  it("boundary: an action that throws reads as unreadable, and is logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    check.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<CheckPayPalStatusButton />);
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "Check PayPal status" }),
    );
    expect(await answer()).toContain("could not read PayPal's status page");
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("boundary: the sandbox snapshot's refusal is read out, with the page", async () => {
    const refusal =
      "Checking PayPal status is off in the sandbox snapshot: PayPal Emulator is showing your last-synced sandbox data and makes no PayPal calls and no changes to it. Click Go back online first.";
    check.mockResolvedValueOnce({ success: false, error: refusal });
    render(<CheckPayPalStatusButton />);
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "Check PayPal status" }),
    );
    expect(await answer()).toContain(refusal);
    expect(
      screen.getByRole("link", {
        name: "PayPal sandbox status (opens in a new tab)",
      }),
    ).toBeTruthy();
  });

  it("boundary: one call per press, and a press while one is in flight adds none", async () => {
    const pending = Promise.withResolvers<PayPalStatusCheck>();
    check.mockReturnValueOnce(pending.promise);
    render(<CheckPayPalStatusButton />);
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Check PayPal status" });
    await user.click(button);
    await user.click(
      screen.getByRole("button", { name: "Checking PayPal status…" }),
    );
    expect(check).toHaveBeenCalledOnce();

    await act(async () =>
      pending.resolve({
        success: true,
        report: { state: "operational", problems: [], checkedAt: CHECKED_AT },
      }),
    );
    await press({ state: "operational", problems: [], checkedAt: CHECKED_AT });
    expect(check).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
