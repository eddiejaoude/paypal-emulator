/**
 * The Webhooks feed's handler-acceptance line on a forward nothing answered
 * (#1181). The Overview card words the same three measured states with the
 * same acceptanceWindow, so the line here is what the two surfaces share:
 * no answer at all reads "No answer" rather than 0%, a mix names both
 * counts, and an answered-only window reads as it always did.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { EventFeed } from "@/components/dashboard/webhooks/event-feed";

function renderLine(
  acceptanceRate: number | null,
  acceptanceOf: number,
  acceptanceNoAnswer: number,
) {
  render(
    <EventFeed
      events={[]}
      total={0}
      page={1}
      pageSize={20}
      acceptanceRate={acceptanceRate}
      acceptanceOf={acceptanceOf}
      acceptanceNoAnswer={acceptanceNoAnswer}
      seededSamples={0}
      onSelect={vi.fn()}
    />,
  );
}

describe("the feed's handler acceptance line", () => {
  it('reads "No answer" when nothing that was forwarded got an answer', () => {
    renderLine(null, 0, 1);

    expect(
      screen.getByText("No answer · last 1 real delivery got no answer"),
    ).toBeTruthy();
    expect(screen.queryByText(/0% handler acceptance/)).toBeNull();
  });

  it("measures the rate over the answered deliveries and names the rest", () => {
    renderLine(50, 2, 1);

    expect(
      screen.getByText(
        "50% handler acceptance · last 2 answered · 1 no answer",
      ),
    ).toBeTruthy();
  });

  it("reads as before when every delivery was answered", () => {
    renderLine(100, 3, 0);

    expect(
      screen.getByText("100% handler acceptance · last 3 real deliveries"),
    ).toBeTruthy();
  });

  it("still says there is nothing real to measure when nothing was offered", () => {
    renderLine(null, 0, 0);

    expect(screen.getByText("No real deliveries yet")).toBeTruthy();
  });
});
