import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { EvidenceBlock } from "@/components/dashboard/journey-recording";
import type { JourneyEvent, StepEvidence } from "@/lib/journey-model";

/**
 * The evidence drawer's reading order, and the idempotency key it used to
 * drop (#356 task 11, measured as still missing by #448).
 *
 * #356 specifies the drawer as summary, important fields and status, request,
 * response, raw payload. It shipped as summary, fields, and one "Recorded
 * payload" block holding whatever the projection put in it, which cannot say
 * the one thing the split exists to say: an absent response is a FACT, and a
 * combined block renders it as a body that happened to be small.
 *
 * A component test rather than a visual or e2e one for the reason
 * journey-trace-table.test.tsx gives: the only states of this surface that
 * hold evidence at all need real proxy traffic, which writes into the one
 * data directory the committed baselines are of. The fixture is a
 * `StepEvidence`, the shape lib/journey-model.ts projects from recorded
 * evidence, because the whole claim is that the drawer reads what was
 * recorded and invents no part of it.
 */

const SHARES: NonNullable<JourneyEvent["sharesRequestId"]> = {
  requestId: "REQ-9F2K",
  attempt: 2,
  of: 2,
};

const FULL: StepEvidence = {
  label: "Capture order response",
  fields: [
    { name: "Capture id", value: "6HD12345XY", mono: true },
    { name: "Capture status", value: "COMPLETED", mono: true },
  ],
  payload: {
    request: { amount: { currency_code: "GBP", value: "10.00" } },
    response: { id: "6HD12345XY", status: "COMPLETED" },
    raw: { verification_status: "SUCCESS" },
  },
};

function summaries(container: HTMLElement): (string | null)[] {
  return Array.from(container.querySelectorAll("summary")).map(
    (element) => element.textContent,
  );
}

describe("the evidence drawer (#356)", () => {
  it("reads summary, fields, request, response, raw payload in that order", () => {
    const { container } = render(<EvidenceBlock evidence={FULL} />);

    expect(summaries(container)).toEqual([
      "Request",
      "Response",
      "Raw payload",
    ]);

    // And the parts above them keep their place: the label the evidence
    // carries, then the fields and the status, then the payloads.
    const text = container.textContent ?? "";
    expect(text.indexOf("Capture order response")).toBeLessThan(
      text.indexOf("Capture id"),
    );
    expect(text.indexOf("Capture status")).toBeLessThan(
      text.indexOf("Request"),
    );
  });

  it("renders nothing for a part the evidence does not carry", () => {
    const { container } = render(
      <EvidenceBlock
        evidence={{
          label: "Forwarding attempt",
          fields: [{ name: "Target", value: "Not configured" }],
          payload: { request: { event_type: "PAYMENT.CAPTURE.COMPLETED" } },
        }}
      />,
    );

    // An unanswered call has no response, and an empty disclosure would say
    // there is a body to open.
    expect(summaries(container)).toEqual(["Request"]);
    expect(screen.queryByText("Response")).toBeNull();
    expect(screen.queryByText("Raw payload")).toBeNull();
  });

  it("gives each part its own named body and its own copy control", () => {
    render(<EvidenceBlock evidence={FULL} />);

    // Named regions, so a keyboard user who lands in a scrollable body is
    // told which body it is. The bodies are the house JsonBlock, so a key is
    // the same colour here as in the API Requests inspector.
    expect(screen.getByLabelText("Response").textContent).toContain(
      '"status": "COMPLETED"',
    );
    expect(screen.getByLabelText("Raw payload").textContent).toContain(
      '"verification_status": "SUCCESS"',
    );

    // One copy control per part, each named for the part it copies rather
    // than three controls called "Copy".
    expect(
      screen.getByRole("button", { name: "Copy raw payload" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy request" })).toBeTruthy();
  });

  it("names the idempotency key a retry shared, and links to the pair", () => {
    render(<EvidenceBlock evidence={FULL} shares={SHARES} />);

    const field = screen.getByText("PayPal-Request-Id").parentElement;
    expect(field).toBeTruthy();
    const value = within(field as HTMLElement);
    // The id verbatim, so it can be quoted in a support ticket.
    expect(value.getByText("REQ-9F2K")).toBeTruthy();
    // And what sharing it MEANS: one operation retried, not two operations.
    expect(
      value.getByText(
        "Attempt 2 of 2 of one idempotent request, so the retry is not a second operation.",
      ),
    ).toBeTruthy();
    expect(
      value
        .getByRole("link", { name: "Show this attempt and its retries" })
        .getAttribute("href"),
    ).toBe("/dashboard/requests?requestId=REQ-9F2K");
  });

  it("says nothing about an idempotency key when no call shared one", () => {
    render(<EvidenceBlock evidence={FULL} />);

    expect(screen.queryByText("PayPal-Request-Id")).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Show this attempt and its retries" }),
    ).toBeNull();
  });
});
