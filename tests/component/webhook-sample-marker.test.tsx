/**
 * The seeded-sample marker on the Webhooks page and the Overview (#1018).
 *
 * A fresh offline start lists the seed's MOCK-RCV-* deliveries, whose
 * attempts are fixtures, as DELIVERED with the sentence "PayPal Emulator forwarded the
 * event and your endpoint returned 2xx", although nothing was sent anywhere.
 * What this pins, on the rendered components:
 *
 *   - every seeded row carries the word "sample", as text, in its own button,
 *     so the status button's accessible name stays the status alone;
 *   - the status of an untouched seeded row says it is a fixture;
 *   - a developer-triggered WH-MOCK-* delivery is real and gets neither;
 *   - a seeded row a real Retry forward reached keeps the marker but loses
 *     the "nothing was sent" sentence, which is no longer true of it;
 *   - the Overview's link rows carry the same word in a focusable chip, with
 *     the sentence that is true of that row, and nothing on a real delivery;
 *   - the Delivered tile names how many of its count are samples, and says
 *     nothing when none are.
 *
 * The Overview chip is tested here rather than end to end because the
 * Overview lists the five newest deliveries, and on the shared e2e server
 * those are rarely the seed's days-old rows.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { EventFeed } from "@/components/dashboard/webhooks/event-feed";
import { CoverageStrip } from "@/components/dashboard/webhooks/coverage-strip";
import { SeededSampleChip } from "@/components/dashboard/webhooks/sample-chip";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";
import userEvent from "@testing-library/user-event";
import type { WebhookDeliveryAttempt, WebhookEventSummary } from "@/types";

// Written out rather than imported from lib/webhook-health, so these pin
// what a developer reads rather than the constant against itself.
const DELIVERED_SENTENCE =
  "PayPal Emulator forwarded the event and your endpoint returned 2xx.";
const SAMPLE_EXPLANATION =
  "Seeded sample from PayPal Emulator's sample data. It never counts toward handler acceptance.";
const SAMPLE_ATTEMPT_EXPLANATION =
  "Seeded sample: this forwarding attempt is a fixture. Nothing was sent to your handler.";

const FIXTURE_ATTEMPT: WebhookDeliveryAttempt = {
  timestamp: "2026-06-14T10:00:00.000Z",
  httpStatus: 200,
  latencyMs: 38,
  url: "http://localhost:3000/api/webhooks/paypal",
};

function event(
  id: string,
  attempts: WebhookDeliveryAttempt[],
): WebhookEventSummary {
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: `CAP-${id}`,
    resourceType: "capture",
    verification: "paypal-emulator-signed",
    blockReason: null,
    origin: "local",
    processed: true,
    processedReason: null,
    faultCase: null,
    timestamp: "2026-06-14T10:00:00.000Z",
    retries: 0,
    attempts,
  };
}

const SEEDED = event(`${MOCK_EVENT_ID_PREFIX}seed-1`, [FIXTURE_ATTEMPT]);
const RETRIED = event(`${MOCK_EVENT_ID_PREFIX}seed-2`, [
  FIXTURE_ATTEMPT,
  { ...FIXTURE_ATTEMPT, trigger: "retry" },
]);
const SIMULATED = event("WH-MOCK-sim-1", [
  { ...FIXTURE_ATTEMPT, trigger: "delivery" },
]);

function renderFeed(events: WebhookEventSummary[]) {
  return render(
    <EventFeed
      events={events}
      total={events.length}
      page={1}
      pageSize={20}
      acceptanceRate={null}
      acceptanceOf={0}
      acceptanceNoAnswer={0}
      seededSamples={events.length}
      onSelect={vi.fn()}
    />,
  );
}

function row(id: string): HTMLElement {
  return screen.getByRole("row", { name: new RegExp(`event ${id}$`) });
}

/** The sentence a button's aria-describedby points at. */
function description(button: HTMLElement): string | null {
  const id = button.getAttribute("aria-describedby");
  return id ? (document.getElementById(id)?.textContent ?? null) : null;
}

describe("the seeded-sample marker in the event feed", () => {
  it("marks an untouched seeded row and says its status is a fixture", () => {
    renderFeed([SEEDED]);
    const seeded = row(SEEDED.id);

    const marker = within(seeded).getByRole("button", { name: "sample" });
    expect(description(marker)).toBe(SAMPLE_EXPLANATION);

    // Exactly the status: the marker is a sibling, not part of its name.
    const status = within(seeded).getByRole("button", { name: "DELIVERED" });
    expect(description(status)).toBe(SAMPLE_ATTEMPT_EXPLANATION);
  });

  it("leaves a developer-triggered WH-MOCK delivery unmarked", () => {
    renderFeed([SIMULATED]);
    const simulated = row(SIMULATED.id);

    expect(
      within(simulated).queryByRole("button", { name: "sample" }),
    ).toBeNull();
    expect(
      description(within(simulated).getByRole("button", { name: "DELIVERED" })),
    ).toBe(DELIVERED_SENTENCE);
  });

  it("keeps the marker but not the fixture sentence once a real retry reached the row", () => {
    renderFeed([RETRIED]);
    const retried = row(RETRIED.id);

    expect(
      within(retried).getByRole("button", { name: "sample" }),
    ).toBeTruthy();
    expect(
      description(within(retried).getByRole("button", { name: "DELIVERED" })),
    ).toBe(DELIVERED_SENTENCE);
  });
});

describe("the seeded-sample chip on the Overview's link rows", () => {
  /** Press Tab once, as a keyboard user would, and read what took focus. */
  async function tabToChip(): Promise<Element | null> {
    await userEvent.setup().tab();
    return document.activeElement;
  }

  it("marks an untouched seeded row with the fixture sentence, reachable by keyboard", async () => {
    render(<SeededSampleChip event={SEEDED} />);

    expect((await tabToChip())?.textContent).toBe(
      `sample ${SAMPLE_ATTEMPT_EXPLANATION}`,
    );
  });

  it("falls back to the general sentence once a real retry reached the row", async () => {
    render(<SeededSampleChip event={RETRIED} />);

    expect((await tabToChip())?.textContent).toBe(
      `sample ${SAMPLE_EXPLANATION}`,
    );
  });

  it("renders nothing for a developer-triggered WH-MOCK delivery", () => {
    const { container } = render(<SeededSampleChip event={SIMULATED} />);
    expect(container.textContent).toBe("");
  });
});

describe("the Delivered tile's seeded-sample hint", () => {
  function renderTiles(deliveredSamples: number) {
    return render(
      <CoverageStrip
        total={13}
        delivered={12}
        deliveredSamples={deliveredSamples}
        failed={1}
        blocked={0}
      />,
    );
  }

  it.each([
    [1, "Includes 1 seeded sample"],
    [12, "Includes 12 seeded samples"],
  ])("names %i seeded sample(s) in the count", (count, hint) => {
    renderTiles(count);
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it("says nothing when none of the count are samples", () => {
    const { container } = renderTiles(0);
    expect(container.textContent).not.toMatch(/seeded/);
  });
});
