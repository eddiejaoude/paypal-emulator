/**
 * components/layout/header/recording-chip.tsx (#523) — the persistent
 * "a journey is recording" indicator.
 *
 * Two contracts: the chip EXISTS only while a recording is open (server-read
 * state, same as every other toolbar chip), and it flashes on the transfers
 * a recording actually captures — a proxied call or a webhook delivery. A
 * sync must not flash it: sync traffic is never stamped into a recording,
 * so a pulse there would claim evidence the recording does not have.
 *
 * Reduced-motion coverage is CSS-side (the flash is a colour fade, which the
 * reduced-motion rules deliberately keep); what is asserted here is the
 * state wiring the colour hangs off.
 */
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

import { RecordingChip } from "@/components/layout/header/recording-chip";
import {
  PAYPAL_EMULATOR_TRANSFER_EVENT,
  type PayPalEmulatorTransferEvent,
} from "@/lib/paypal-emulator-stream";

const OPEN = { id: "journey-1", startedAt: new Date().toISOString() };

function transfer(detail: PayPalEmulatorTransferEvent) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(PAYPAL_EMULATOR_TRANSFER_EVENT, { detail }),
    );
  });
}

describe("RecordingChip", () => {
  it("renders nothing while no recording is open", () => {
    render(<RecordingChip recording={null} />);
    expect(screen.queryByTestId("recording-chip")).toBeNull();
  });

  it("names the recorder and how long it has been open", () => {
    render(
      <RecordingChip
        recording={{
          id: "journey-1",
          startedAt: new Date(Date.now() - 83_000).toISOString(),
        }}
      />,
    );
    const chip = screen.getByTestId("recording-chip");
    expect(chip.getAttribute("href")).toBe("/dashboard/journeys/record");
    expect(chip.textContent).toContain("Recording");
    expect(chip.textContent).toContain("1:23");
  });

  it("marks the chip as flashing for recorded transfer kinds", () => {
    render(<RecordingChip recording={OPEN} />);
    const chip = screen.getByTestId("recording-chip");
    expect(chip.hasAttribute("data-flashing")).toBe(false);

    transfer({ kind: "api-request", direction: "outbound", outcome: "ok" });
    expect(chip.hasAttribute("data-flashing")).toBe(true);

    transfer({ kind: "webhook", direction: "inbound", outcome: "ok" });
    expect(chip.hasAttribute("data-flashing")).toBe(true);
  });

  it("does not flash for a sync because it is not recorded", () => {
    render(<RecordingChip recording={OPEN} />);
    const chip = screen.getByTestId("recording-chip");

    transfer({ kind: "sync", direction: "inbound", outcome: "ok" });
    expect(chip.hasAttribute("data-flashing")).toBe(false);
  });

  it("ignores a paypal-emulator:transfer with no usable detail", () => {
    render(<RecordingChip recording={OPEN} />);
    const chip = screen.getByTestId("recording-chip");

    act(() => {
      window.dispatchEvent(new CustomEvent(PAYPAL_EMULATOR_TRANSFER_EVENT));
      window.dispatchEvent(
        new CustomEvent(PAYPAL_EMULATOR_TRANSFER_EVENT, { detail: "webhook" }),
      );
    });
    expect(chip.hasAttribute("data-flashing")).toBe(false);
  });

  it("holds the flash for the complete arrival window", () => {
    vi.useFakeTimers();
    try {
      render(<RecordingChip recording={OPEN} />);
      const chip = screen.getByTestId("recording-chip");

      transfer({ kind: "webhook", direction: "inbound", outcome: "ok" });
      expect(chip.hasAttribute("data-flashing")).toBe(true);

      act(() => vi.advanceTimersByTime(1_199));
      expect(chip.hasAttribute("data-flashing")).toBe(true);
      act(() => vi.advanceTimersByTime(1));
      expect(chip.hasAttribute("data-flashing")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
