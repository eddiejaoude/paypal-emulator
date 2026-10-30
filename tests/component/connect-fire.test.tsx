/**
 * `components/dashboard/connect-fire`: Connect step 2's "Fire
 * PAYMENT.CAPTURE.COMPLETED at my handler" (#1248).
 *
 * The action is stubbed with the result shapes `sandboxFireMockWebhook`
 * returns (tests/unit/fire-delivery-result.test.ts holds the action to
 * them), so each state is rendered from the result it belongs to: a
 * delivery the handler accepted, one it rejected, one nobody answered, and
 * the two refusals that sent nothing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FireAtHandler } from "@/components/dashboard/connect-fire";
import { sandboxFireMockWebhook } from "@/app/actions/sandbox";
import type { SandboxResult } from "@/app/actions/sandbox";
import {
  NO_FORWARD_TARGET_ENDPOINT,
  SET_FORWARD_TARGET_NEXT_STEP,
} from "@/lib/mode-copy";

vi.mock("@/app/actions/sandbox", () => ({
  sandboxFireMockWebhook: vi.fn(),
}));

const fire = vi.mocked(sandboxFireMockWebhook);

const DELIVERY = {
  eventId: "WH-CONNECT-0001",
  latencyMs: 42,
  targetUrl: "http://127.0.0.1:3000/api/webhooks/paypal",
};

const BUTTON = /^Fire PAYMENT\.CAPTURE\.COMPLETED at my handler$/;

function renderFire(props: Partial<Parameters<typeof FireAtHandler>[0]> = {}) {
  const onNoTarget = vi.fn();
  render(<FireAtHandler mode="offline" onNoTarget={onNoTarget} {...props} />);
  return { onNoTarget };
}

/** The status region's text, which is what a screen reader announces. */
function statusText(): string {
  return screen.getByRole("status").textContent ?? "";
}

/**
 * Press the fire button and wait for the action to settle: the result lands
 * after the action's await, in the commit that ends the pending state.
 */
async function press(): Promise<HTMLElement> {
  const button = screen.getByRole("button", { name: BUTTON });
  await userEvent.click(button);
  await waitFor(() => {
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });
  return button;
}

afterEach(() => {
  fire.mockReset();
});

describe("Fire at my handler", () => {
  it("shows a delivered event's status, latency, answer and a link to it", async () => {
    fire.mockResolvedValue({
      success: true,
      endpoint: DELIVERY.targetUrl,
      method: "POST",
      delivery: {
        ...DELIVERY,
        status: 200,
        response: {
          body: '{"received":true}',
          truncated: false,
          contentType: "application/json",
          headers: { "content-type": "application/json" },
        },
      },
    });
    renderFire();
    const button = await press();

    const status = screen.getByRole("status");
    expect(statusText()).toContain("HTTP 200 · 42 ms");
    expect(statusText()).toContain("Your handler accepted it.");
    expect(within(status).getByText("HTTP 200 · 42 ms").className).toContain(
      "text-green-400",
    );
    expect(
      within(status)
        .getByRole("link", { name: "Open the delivery" })
        .getAttribute("href"),
    ).toBe("/dashboard/webhooks?event=WH-CONNECT-0001");
    // The handler's recorded answer (#1220), behind its disclosure.
    within(status).getByRole("button", {
      name: /^Response \(application\/json, 17 bytes shown\)$/,
    });
    expect(fire).toHaveBeenCalledWith("PAYMENT.CAPTURE.COMPLETED");
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("boundary: a 500 shows the status and the link, and nothing green", async () => {
    fire.mockResolvedValue({
      success: false,
      endpoint: DELIVERY.targetUrl,
      method: "POST",
      error: "Endpoint returned 500.",
      delivery: { ...DELIVERY, status: 500 },
    });
    renderFire();
    await press();

    const status = screen.getByRole("status");
    expect(statusText()).toContain("HTTP 500 · 42 ms");
    expect(statusText()).toContain("Your handler answered 500.");
    expect(status.querySelector(".text-green-400")).toBeNull();
    within(status).getByRole("link", { name: "Open the delivery" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("boundary: an unanswered delivery shows the action's sentence, never HTTP 0", async () => {
    const sentence =
      "Your app did not answer that delivery. Check that it is running at your forward target, then send again. The transport reported: fetch failed.";
    fire.mockResolvedValue({
      success: false,
      endpoint: DELIVERY.targetUrl,
      method: "POST",
      error: sentence,
      delivery: { ...DELIVERY, status: null },
    });
    renderFire();
    await press();

    expect(statusText()).toContain(sentence);
    expect(statusText()).not.toContain("HTTP");
    within(screen.getByRole("status")).getByRole("link", {
      name: "Open the delivery",
    });
  });

  it("boundary: no forward target is an alert pointing at the field above, with no link, and focus goes there", async () => {
    // The action's own sentence, Settings pointer and all, as the Test Lab
    // and MCP read it.
    fire.mockResolvedValue({
      success: false,
      endpoint: NO_FORWARD_TARGET_ENDPOINT,
      method: "POST",
      error: `No forward target is set, so PayPal Emulator has nowhere to deliver this event. ${SET_FORWARD_TARGET_NEXT_STEP}`,
    });
    const { onNoTarget } = renderFire();
    await press();

    expect(screen.getByRole("alert").textContent).toBe(
      "No forward target is set, so PayPal Emulator has nowhere to deliver this event. Enter your handler's URL in the forward target field above.",
    );
    expect(statusText()).toBe("");
    expect(screen.queryByRole("link")).toBeNull();
    expect(onNoTarget).toHaveBeenCalledTimes(1);

    // A second identical refusal mounts a fresh alert, so it is announced.
    const first = screen.getByRole("alert");
    await press();
    expect(screen.getByRole("alert")).not.toBe(first);
    expect(onNoTarget).toHaveBeenCalledTimes(2);
  });

  // The snapshot refusal comes first in the action whether or not a target
  // is set (app/actions/sandbox.ts), and names the target URL or none.
  it.each([
    ["with a target set", "http://127.0.0.1:3000/api/webhooks/paypal"],
    ["with no target set", ""],
  ])(
    "boundary: the snapshot refusal %s keeps focus on the button and its own words",
    async (_case, endpoint) => {
      const error = "Firing a mock webhook is off in the sandbox snapshot.";
      fire.mockResolvedValue({
        success: false,
        endpoint,
        method: "POST",
        error,
      });
      const { onNoTarget } = renderFire();
      const button = await press();

      expect(screen.getByRole("alert").textContent).toBe(error);
      expect(onNoTarget).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
    },
  );

  it("boundary: two quick presses fire one event", async () => {
    const pending = Promise.withResolvers<SandboxResult>();
    fire.mockReturnValue(pending.promise);
    renderFire();
    const button = screen.getByRole("button", { name: BUTTON });
    await userEvent.click(button);
    expect(button.textContent).toBe("Firing…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(button);
    expect(fire).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        success: true,
        endpoint: DELIVERY.targetUrl,
        method: "POST",
        delivery: { ...DELIVERY, status: 200 },
      });
    });
    expect(statusText()).toContain("HTTP 200");
  });

  it("says on the sandbox target that PayPal cannot verify the event, and still fires", async () => {
    fire.mockResolvedValue({
      success: true,
      endpoint: DELIVERY.targetUrl,
      method: "POST",
      delivery: { ...DELIVERY, status: 200 },
    });
    renderFire({ mode: "sandbox" });

    screen.getByText(/PayPal Emulator signs this event, not PayPal/);
    await userEvent.click(screen.getByRole("button", { name: BUTTON }));
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("offline, says nothing about the sandbox", () => {
    renderFire();
    expect(screen.queryByText(/PayPal Emulator signs this event/)).toBeNull();
  });
});
