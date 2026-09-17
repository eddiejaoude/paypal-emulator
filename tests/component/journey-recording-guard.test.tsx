import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { JourneyRecording } from "@/components/dashboard/journey-recording";
import { SOURCES, type Journey } from "@/lib/journey-model";

/**
 * The one state the recording page must never paint quietly (#356).
 *
 * `Journey.steps` is empty for every root that is not an order, and a
 * recording's root is always its order, so this page is always handed the
 * six-step guide. If the store ever hands it a session without one, the
 * stepper is an empty band and the live region counts "0 of 0 steps
 * checked": a page that looks like it is working and has recorded nothing.
 * So the page says what is wrong instead, and this test is what keeps it
 * saying it.
 */

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/actions/journey-recording", () => ({
  discardRecordingAction: vi.fn(),
  keepSeparateAction: vi.fn(),
  saveRecordingAction: vi.fn(),
  startRecordingAction: vi.fn(),
  switchFocusAction: vi.fn(),
}));

const WITHOUT_GUIDE: Journey = {
  id: "jr_1",
  recordingId: "rec_1",
  source: "app",
  mode: "sandbox",
  status: "recording",
  title: "Recording",
  startedAt: "2026-09-17T09:00:00.000Z",
  proxyBase: "http://127.0.0.1:4000/api/paypal",
  events: [],
  resources: [],
  steps: [],
  otherRoots: [],
  outcome: "incomplete",
};

describe("a recording handed no checkout guide (#356)", () => {
  it("says so rather than drawing an empty stepper", () => {
    render(
      <JourneyRecording
        journey={WITHOUT_GUIDE}
        sources={SOURCES}
        mode="sandbox"
      />,
    );

    expect(screen.getByRole("alert").textContent).toBe(
      "Studio cannot show the checkout guide for this recording, because " +
        "the recording has no checkout at its root. Nothing was lost: the " +
        "session is still open and every call is still being recorded. Open " +
        "the journeys list to read what it has recorded so far.",
    );
    // No stepper over no steps, and no count read off one.
    expect(screen.queryByRole("list", { name: "Checkout guide" })).toBeNull();
    expect(screen.queryByText(/steps checked/)).toBeNull();
    // The message carries the way on, because "open the journeys list" with
    // no control is half a message.
    expect(
      screen.getByRole("link", { name: "Go to journeys" }).getAttribute("href"),
    ).toBe("/dashboard/journeys");
  });
});
