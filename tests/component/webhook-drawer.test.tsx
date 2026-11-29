/**
 * The webhook drawer's motion contract (#523): a directed pipeline for the
 * four independent delivery states, evidence links for the ids the payload
 * carries, an optimistic row while a retry is in flight, retry feedback
 * whose geometry cannot move, the re-verify button's failure feedback
 * (#573), a settled re-verify outcome that survives the footer swap
 * (#651), and focus that stays on the footer button through either action
 * (#738).
 *
 * jsdom cannot see a media query or play a transition, so what is asserted
 * here is the mechanism, not the pixels: the `starting:` entry styles and
 * the `motion-reduce:` guards that make every animation a no-op under
 * prefers-reduced-motion, and the fixed-width slots that keep the footer's
 * feedback from changing the button's shape.
 *
 * The seams are `getWebhookEventDetail` (the drawer's fetch-on-mount) and
 * `fetch` (the PUT the retry button sends and the PATCH re-verify sends),
 * both mocked at the module edge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WebhookDeliveryAttempt, WebhookEvent } from "@/types";
import { TRUNCATED_SUFFIX } from "@/lib/redact";
import { DEV_SERVER_NEXT_STEP } from "@/lib/mode-copy";
import { EventMeta } from "@/components/dashboard/webhooks/event-meta";
import { AttemptTimeline } from "@/components/dashboard/webhooks/attempt-timeline";
import { EventDrawer } from "@/components/dashboard/webhooks/payload-drawer";
import { startTransition } from "react";
import { renderToString } from "react-dom/server";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";

const routing = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routing.refresh }),
}));

const actions = vi.hoisted(() => ({ detail: vi.fn() }));
vi.mock("@/app/actions/webhook", () => ({
  getWebhookEventDetail: actions.detail,
}));

function attempt(
  over: Partial<WebhookDeliveryAttempt> = {},
): WebhookDeliveryAttempt {
  return {
    timestamp: "2026-09-01T12:00:00.000Z",
    httpStatus: 200,
    latencyMs: 42,
    url: "https://yourapp.com/api/webhooks/paypal",
    ...over,
  };
}

function event(over: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: "WH-TEST-1",
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-TEST-1",
    resourceType: "capture",
    verification: "verified",
    processed: true,
    timestamp: "2026-09-01T12:00:00.000Z",
    retries: 0,
    payload: { id: "WH-TEST-1", event_type: "PAYMENT.CAPTURE.COMPLETED" },
    attempts: [attempt()],
    ...over,
  };
}

const fetchMock = vi.fn();
const originalClipboard = Object.getOwnPropertyDescriptor(
  window.navigator,
  "clipboard",
);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  actions.detail.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalClipboard) {
    Object.defineProperty(window.navigator, "clipboard", originalClipboard);
  }
});

/** Mount the drawer for `evt` and wait for the fetch-on-mount to land. */
async function openDrawer(evt: WebhookEvent, overrideActive = false) {
  actions.detail.mockResolvedValue(evt);
  render(
    <EventDrawer
      eventId={evt.id}
      onClose={() => {}}
      overrideActive={overrideActive}
    />,
  );
  // The attempts section only exists once the fetched event has — and the
  // heading's text is unique, unlike the event type which also appears in
  // the payload JSON below it.
  await waitFor(() =>
    expect(screen.getByText(/Delivery attempts \(/)).toBeTruthy(),
  );
}

describe("the delivery pipeline", () => {
  it("lays the four independent states out in transfer order, with the legs named", () => {
    render(<EventMeta event={event()} />);

    const pipeline = screen.getByRole("list", { name: "Delivery pipeline" });
    const stages = pipeline.querySelectorAll("li");
    // Numbering makes the transfer order explicit even when the responsive
    // grid wraps from four columns to two.
    const names = [...stages].map((li) => li.querySelector("p")?.textContent);
    expect(names).toEqual([
      "1. Received",
      "2. Verified",
      "3. Forwarded",
      "4. Processed",
    ]);
    // Direction is on the strip: inbound for the delivery, outbound for the
    // forward, nothing claimed for the two PayPal Emulator-internal steps.
    expect(pipeline.textContent).toContain("PayPal → PayPal Emulator");
    expect(pipeline.textContent).toContain("PayPal Emulator → your app");
    expect(pipeline.textContent).not.toContain("your app → PayPal Emulator");
    for (const stage of stages) {
      expect(stage.querySelector("div")?.className).toContain("min-h-28");
    }
    expect(screen.getByText("Applied")).toBeTruthy();
  });

  it("keeps each stage's verdict its own on a refused delivery", () => {
    // A forged delivery PayPal Emulator stored, judged and never forwarded: the strip
    // must say all four answers at once without implying one caused another.
    render(
      <EventMeta
        event={event({
          status: "BLOCKED",
          verification: "failed",
          processed: false,
          blockReason: "signature-failed",
        })}
      />,
    );

    expect(screen.getByText("FAILED")).toBeTruthy();
    expect(screen.getByText("BLOCKED")).toBeTruthy();
    expect(screen.getAllByText("Not applied").length).toBeGreaterThan(0);
    expect(screen.getByTestId("forward-rejection").textContent).toContain(
      "Not forwarded to your app",
    );
  });

  it("says the apply failed, in red and in words, for a verified event whose processing threw (#876)", () => {
    render(
      <EventMeta
        event={event({ processed: false, processedReason: "failed" })}
      />,
    );

    const verdict = screen.getByText("Apply failed");
    expect(verdict.className).toContain("text-red-400");
    expect(verdict.closest("[title]")?.getAttribute("title")).toBe(
      "PayPal Emulator hit an error applying this event. The server log has the details under this event id.",
    );
    expect(screen.getByTestId("processing-outcome").textContent).toContain(
      "The server log has the details under this event id.",
    );
    expect(screen.queryByText("Not applied")).toBeNull();
  });

  it.each([
    ["body-not-json", "its body is not JSON."],
    ["no-resource", "its body has no resource to apply."],
    ["no-subscription-id", "its resource names no subscription."],
    ["unsupported-event-type", "it does not act on this event type."],
    ["no-price", "no price is known for its plan"],
  ] as const)(
    "shows the stored reason for a %s row, not the eligibility hint (#876)",
    (processedReason, reason) => {
      render(
        <EventMeta event={event({ processed: false, processedReason })} />,
      );

      const verdict = screen.getByText("Not applied");
      const hint = verdict.closest("[title]")?.getAttribute("title") ?? "";
      expect(hint).toContain(reason);
      expect(hint).not.toContain("only acts on events PayPal confirmed");
      expect(screen.getByTestId("processing-outcome").textContent).toContain(
        reason,
      );
    },
  );

  it("keeps the eligibility hint for a not-applied row with no reason, and writes no reason out", () => {
    // An unconfirmed delivery PayPal Emulator never tried to apply, or a row stored
    // before reasons were recorded.
    render(
      <EventMeta
        event={event({
          verification: "unverified",
          processed: false,
          processedReason: null,
        })}
      />,
    );

    expect(
      screen.getByText("Not applied").closest("[title]")?.getAttribute("title"),
    ).toBe(
      "PayPal Emulator did not apply this event to its own tables: it only acts on events PayPal confirmed, or that it fetched itself.",
    );
    expect(screen.queryByTestId("processing-outcome")).toBeNull();
  });

  it("marks a stage waiting on PayPal as pending, and its pulse is still under reduced motion", () => {
    const { container } = render(
      <EventMeta event={event({ verification: "verification-pending" })} />,
    );

    expect(screen.getByText("Verification pending")).toBeTruthy();
    const pulse = container.querySelector(".animate-pulse");
    expect(pulse).toBeTruthy();
    expect(pulse?.className).toContain("motion-reduce:animate-none");
  });

  it("plays the arrival transition only on the verdict element that changed", () => {
    const view = render(<EventMeta event={event()} />);
    expect(screen.getByText("Verified by PayPal")).toBeTruthy();

    view.rerender(
      <EventMeta event={event({ verification: "verification-pending" })} />,
    );

    const verdict = screen.getByText("Verification pending");
    // The changed verdict is a NEW element (keyed by its text), carrying the
    // entry transition; the unchanged stages' verdicts keep their nodes.
    expect(verdict.className).toContain("starting:translate-y-1");
    expect(verdict.className).toContain("duration-[1200ms]");
    expect(verdict.className).toContain("motion-reduce:transition-none");
  });
});

describe("evidence in the meta grid", () => {
  it("links the related ids the payload carried into their own journeys", () => {
    render(
      <EventMeta
        event={event({
          relatedOrderId: "ORD-RELATED-1",
          relatedSubscriptionId: "SUB-RELATED-1",
        })}
      />,
    );

    expect(
      screen
        .getByRole("link", {
          name: "Inspect journey for ORD-RELATED-1",
        })
        .getAttribute("href"),
    ).toBe("/dashboard/journeys/ORD-RELATED-1");
    expect(
      screen
        .getByRole("link", {
          name: "Inspect journey for SUB-RELATED-1",
        })
        .getAttribute("href"),
    ).toBe("/dashboard/journeys/SUB-RELATED-1");
    // And the delivery's own resource keeps its link too.
    expect(
      screen.getByRole("link", {
        name: "Inspect journey for CAP-TEST-1",
      }),
    ).toBeTruthy();
  });

  it("offers a copy control for the resource id", () => {
    render(<EventMeta event={event()} />);

    expect(
      screen.getByRole("button", { name: "Copy resource ID" }),
    ).toBeTruthy();
  });
});

describe("what the developer's handler did (#1268)", () => {
  const AT = "2026-09-01T12:00:05.000Z";

  function handlerBlock(over: Partial<WebhookEvent>): string {
    render(<EventMeta event={event(over)} />);
    return screen.getByTestId("handler-verification").textContent ?? "";
  }

  it.each([
    [
      "a SUCCESS",
      { handlerVerification: { state: "verified", at: AT, reason: null } },
      /^Your handlerVerified by your handler: verify-webhook-signature answered SUCCESS at .+\.$/,
    ],
    [
      "a FAILURE the emulator explained",
      {
        handlerVerification: {
          state: "failed",
          at: AT,
          reason: "webhook-id-mismatch",
        },
      },
      /answered FAILURE at .+\.webhook_id is not the endpoint id this delivery was signed for\./,
    ],
    [
      "a sandbox FAILURE, which carries no reason",
      { handlerVerification: { state: "failed", at: AT, reason: null } },
      /answered FAILURE at .+\.PayPal gives no reason\.$/,
    ],
    [
      "a certificate fetch during the delivery",
      {
        handlerVerification: { state: "self-verified", at: AT, reason: null },
      },
      /fetched the signing certificate while this delivery was in flight, so it verifies signatures itself\.$/,
    ],
    [
      "an accepted delivery after an earlier certificate fetch",
      { handlerVerification: null, certFetchedAt: AT },
      /fetched the signing certificate at .+\. PayPal Emulator cannot see a self-check on each delivery\.$/,
    ],
  ] as const)("says so in words for %s", (_name, over, expected) => {
    expect(handlerBlock(over)).toMatch(expected);
  });

  it("says nothing was seen, and links to how, for an unstamped delivery nothing fetched a certificate for", () => {
    expect(handlerBlock({ handlerVerification: null })).toContain(
      "No verification by your handler seen yet.",
    );
    expect(
      screen
        .getByRole("link", { name: "Read how to verify a delivery" })
        .getAttribute("href"),
    ).toBe("/docs/webhooks#signature-verification-real-even-offline");
  });

  it("does not credit a certificate fetch to a delivery the handler never accepted", () => {
    expect(
      handlerBlock({
        status: "FAILED",
        handlerVerification: null,
        certFetchedAt: AT,
      }),
    ).toContain("No verification by your handler seen yet.");
  });
});

describe("the attempt timeline", () => {
  it("shows an optimistic in-flight row last, where the recorded attempt will land", () => {
    const { container } = render(
      <AttemptTimeline
        attempts={[
          attempt({ timestamp: "2026-09-01T12:00:00.000Z", httpStatus: 500 }),
          attempt({ timestamp: "2026-09-01T12:01:00.000Z" }),
        ]}
        pending
      />,
    );

    const row = screen.getByTestId("attempt-in-flight");
    expect(row.textContent).toContain("Attempt in flight");
    expect(row.querySelector(".animate-pulse")).toBeTruthy();
    // Oldest first, as stored, and the attempt being made now after them:
    // the newest is the bottom row both before and after it is recorded.
    const rows = Array.from(container.firstElementChild?.children ?? []);
    expect(rows.map((r) => r.querySelector("span")?.textContent)).toEqual([
      "HTTP 500",
      "HTTP 200",
      "Attempt in flight",
    ]);
    expect(rows.at(-1)).toBe(row);
  });

  it("shows no optimistic row when nothing is in flight", () => {
    render(<AttemptTimeline attempts={[attempt()]} />);

    expect(screen.queryByTestId("attempt-in-flight")).toBeNull();
  });

  it("brings a retry's rows into view, the in-flight row and then the recorded one in its place, and scrolls for nothing else", () => {
    // With a few attempts the newest row sits below the fold; jsdom has no layout,
    // so what is asserted is which row asked to be shown, and when.
    const scrolled: Element[] = [];
    const scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this);
      });
    try {
      const delivered = [attempt({ trigger: "delivery" })];
      const view = render(<AttemptTimeline attempts={delivered} />);
      // Opening the drawer leaves the scroll where it is.
      expect(scrolled).toEqual([]);

      view.rerender(<AttemptTimeline attempts={delivered} pending />);
      expect(scrolled).toEqual([screen.getByTestId("attempt-in-flight")]);

      // The PUT answered, the re-fetch has not: nothing new to show yet.
      view.rerender(<AttemptTimeline attempts={delivered} />);
      expect(scrolled).toHaveLength(1);

      const recorded = [
        attempt({ trigger: "delivery" }),
        attempt({ timestamp: "2026-09-01T12:05:00.000Z", trigger: "retry" }),
      ];
      view.rerender(<AttemptTimeline attempts={recorded} />);
      expect(scrolled).toHaveLength(2);
      expect(scrolled[1]?.textContent).toContain(
        "Retry forward from PayPal Emulator",
      );

      // A later re-fetch of the same attempts is not a new arrival.
      view.rerender(<AttemptTimeline attempts={[...recorded]} />);
      expect(scrolled).toHaveLength(2);
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it("mounts every recorded row with the arrival transition and its reduced-motion guard", () => {
    const { container } = render(
      <AttemptTimeline
        attempts={[
          attempt({ timestamp: "2026-09-01T12:01:00.000Z" }),
          attempt({ timestamp: "2026-09-01T12:00:00.000Z", httpStatus: 500 }),
        ]}
      />,
    );

    const rows = container.querySelectorAll("[class*='starting:']");
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.className).toContain("motion-reduce:transition-none");
    }
  });

  it("says what sent each attempt, and claims nothing for an attempt recorded before that was tracked", () => {
    render(
      <AttemptTimeline
        attempts={[
          attempt({ timestamp: "2026-09-01T12:00:00.000Z" }),
          attempt({
            timestamp: "2026-09-01T12:01:00.000Z",
            httpStatus: 500,
            trigger: "delivery",
            transmissionId: "tx-paypal-1",
          }),
          attempt({
            timestamp: "2026-09-01T12:02:00.000Z",
            trigger: "delivery",
            transmissionId: "tx-paypal-2",
          }),
          attempt({
            timestamp: "2026-09-01T12:03:00.000Z",
            trigger: "retry",
            transmissionId: "tx-paypal-1",
          }),
        ]}
      />,
    );

    expect(
      screen.getAllByTestId("attempt-source").map((row) => row.textContent),
    ).toEqual([
      "Delivery, transmission tx-paypal-1",
      "Delivery, transmission tx-paypal-2",
      "Retry forward from PayPal Emulator, transmission tx-paypal-1",
    ]);
  });
});

describe("the handler's answer under each attempt (#1220)", () => {
  const answered = (
    response: NonNullable<WebhookDeliveryAttempt["response"]>,
  ) => attempt({ httpStatus: 500, response });

  it("opens and closes the answer from a button that keeps focus, by click, Enter and Space", async () => {
    const user = userEvent.setup();
    render(
      <AttemptTimeline
        attempts={[
          answered({
            body: '{"error":"boom"}',
            truncated: false,
            contentType: "application/json",
            headers: { "content-type": "application/json" },
          }),
        ]}
      />,
    );

    const button = screen.getByRole("button", {
      name: "Response (application/json, 16 bytes shown)",
    });
    const panel = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    );
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.hidden).toBe(true);

    await user.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.hidden).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(
      screen.getByRole("group", { name: "Response headers" }).textContent,
    ).toBe("content-type: application/json");
    // Pretty-printed, like the payload below it.
    expect(
      screen.getByRole("group", { name: "Response body" }).textContent,
    ).toBe('{\n  "error": "boom"\n}');
    expect(
      screen.getByRole("button", { name: "Copy response body" }),
    ).toBeTruthy();

    await user.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await user.keyboard(" ");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button);
  });

  it("says when the cap cut the body, and when the rest never arrived", () => {
    render(
      <AttemptTimeline
        attempts={[
          answered({
            body: `${"x".repeat(4096)}${TRUNCATED_SUFFIX}`,
            truncated: true,
            contentType: "text/plain",
            headers: {},
          }),
          answered({
            body: `partial${TRUNCATED_SUFFIX}`,
            truncated: true,
            headers: {},
          }),
        ]}
      />,
    );

    // The label counts the body's own bytes, not the marker after them.
    expect(
      screen.getByRole("button", {
        name: "Response (text/plain, 4096 bytes shown)",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Response (no content type, 7 bytes shown)",
      }),
    ).toBeTruthy();
    expect(
      screen.getByText("Showing the first 4 KB of the response."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "The rest of the response did not arrive. Showing the part that did.",
      ),
    ).toBeTruthy();
  });

  it("names an empty answer and a body it did not keep, with nothing to copy", () => {
    render(
      <AttemptTimeline
        attempts={[
          answered({ body: "", truncated: false, headers: {} }),
          answered({
            body: "(non-text body, not stored)",
            truncated: false,
            contentType: "image/png",
            headers: { "content-type": "image/png" },
          }),
        ]}
      />,
    );

    expect(screen.getByText("The response had no body.")).toBeTruthy();
    expect(screen.getByText("(non-text body, not stored)")).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Response (image/png, 0 bytes shown)",
      }),
    ).toBeTruthy();
    // Queried with the panels still closed, so hidden elements count.
    expect(
      screen.queryByRole("button", {
        name: "Copy response body",
        hidden: true,
      }),
    ).toBeNull();
    expect(
      screen
        .getAllByRole("group", { name: "Response headers", hidden: true })
        .map((block) => block.textContent),
    ).toEqual([
      "(none of the recorded headers were sent)",
      "content-type: image/png",
    ]);
  });

  it("says an older attempt's answer was not recorded, and gives a transport error no disclosure", () => {
    render(
      <AttemptTimeline
        attempts={[
          attempt({ httpStatus: 500 }),
          attempt({
            timestamp: "2026-09-01T12:01:00.000Z",
            httpStatus: null,
            error: "fetch failed: ECONNREFUSED",
          }),
        ]}
      />,
    );

    expect(
      screen.getAllByText("Response body not recorded for this attempt."),
    ).toHaveLength(1);
    expect(screen.getByText("fetch failed: ECONNREFUSED")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Response/ })).toBeNull();
  });
});

describe("an attempt nothing answered (#1181)", () => {
  it('reads "No response", never "HTTP 0", and keeps the transport error', () => {
    const { container } = render(
      <AttemptTimeline
        attempts={[
          attempt({
            httpStatus: null,
            error: "connect ECONNREFUSED 127.0.0.1:3001",
          }),
          attempt({ timestamp: "2026-09-01T12:01:00.000Z" }),
        ]}
      />,
    );

    const noResponse = screen.getByText("No response");
    // Text, in the same weight and color an error status has, and read with
    // the attempt rather than hidden from assistive tech.
    expect(noResponse.className).toContain("text-red-400");
    expect(noResponse.className).toContain("font-semibold");
    expect(noResponse.closest("[aria-hidden]")).toBeNull();
    expect(
      screen.getByText("connect ECONNREFUSED 127.0.0.1:3001"),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("HTTP 0");
    // The answered attempt beside it still names its status.
    expect(screen.getByText("HTTP 200")).toBeTruthy();
    // The dot is never the green of an accepted answer.
    const dots = container.querySelectorAll(".rounded-full");
    expect(dots[0]?.className).toContain("bg-red-400");
    expect(dots[1]?.className).toContain("bg-green-400");
  });
});

describe("the drawer's copy affordances", () => {
  it("copies the two ids a handler names in code", async () => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: vi.fn(() => Promise.resolve()) },
      configurable: true,
      writable: true,
    });
    await openDrawer(event());

    const copyType = screen.getByRole("button", { name: "Copy event type" });
    const copyId = screen.getByRole("button", { name: "Copy event ID" });
    expect(copyType).toBeTruthy();
    expect(copyId).toBeTruthy();

    await act(async () => {
      fireEvent.click(copyId);
    });
    expect(copyId.textContent).toContain("Copied");
  });

  it("uses the wide desktop drawer needed by the four-stage pipeline", async () => {
    await openDrawer(event());
    const drawer = screen.getByRole("dialog");
    expect(drawer.className).toContain("max-w-[760px]");
  });

  it("reports payload copy success", async () => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: vi.fn(() => Promise.resolve()) },
      configurable: true,
      writable: true,
    });
    await openDrawer(event());

    const copyJson = screen.getByRole("button", { name: "Copy JSON" });
    await act(async () => fireEvent.click(copyJson));
    expect(copyJson.textContent).toContain("Copied");
  });
});

describe("the retry button's fixed feedback", () => {
  it("shows the in-flight attempt while forwarding, then the recorded one in its place", async () => {
    let resolveForward: (res: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveForward = resolve;
        }),
    );
    await openDrawer(event({ attempts: [attempt({ trigger: "delivery" })] }));
    // The re-fetch after the retry returns the attempt the store appended.
    actions.detail.mockResolvedValueOnce(
      event({
        retries: 1,
        attempts: [
          attempt({ trigger: "delivery" }),
          attempt({ timestamp: "2026-09-01T12:05:00.000Z", trigger: "retry" }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));

    // While the PUT is unanswered the button says so and the timeline shows
    // the optimistic row — the list speaks before the attempt is recorded,
    // at the bottom, after the delivery already there.
    expect(screen.getByText("Forwarding…")).toBeTruthy();
    const inFlight = screen.getByTestId("attempt-in-flight");
    expect(
      screen.getByTestId("attempt-source").compareDocumentPosition(inFlight) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await act(async () => {
      resolveForward(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Forwarded" })).toBeTruthy(),
    );
    expect(screen.queryByTestId("attempt-in-flight")).toBeNull();
    // The drawer's own event is re-fetched so the recorded attempt lands,
    // in the row the in-flight one held, and the confirmation says where.
    expect(actions.detail).toHaveBeenCalledTimes(2);
    expect(routing.refresh).toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.getAllByTestId("attempt-source").map((r) => r.textContent),
      ).toEqual(["Delivery", "Retry forward from PayPal Emulator"]),
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Recorded. The newest attempt is at the bottom of the timeline.",
    );
  });

  it("keeps focus on the busy retry button and sends one forward for two presses", async () => {
    let resolveForward: (res: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveForward = resolve;
        }),
    );
    await openDrawer(event());
    const retry = screen.getByRole("button", { name: /Retry forward/ });
    retry.focus();

    fireEvent.click(retry);

    expect(retry.textContent).toContain("Forwarding…");
    // A browser moves focus off a control that turns `disabled` while
    // focused, out of the dialog (#738), so busy is aria-disabled instead.
    expect(retry.hasAttribute("disabled")).toBe(false);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(retry);
    fireEvent.click(retry);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveForward(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    });
    await waitFor(() => expect(retry.textContent).toContain("Forwarded"));
    expect(retry.getAttribute("aria-disabled")).toBeNull();
    expect(document.activeElement).toBe(retry);
  });

  it("announces the full fallback when a failed route response carries an empty message", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: "" }), { status: 500 }),
    );
    await openDrawer(event());

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Retry failed/ })).toBeTruthy(),
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe(
      "PayPal Emulator could not retry this webhook event. Check the event and forward target, then retry the forward.",
    );
    // The button's accessible name is the fixed label alone — the sentence
    // that used to wrap it taller now lives outside it.
    expect(screen.getByRole("button", { name: "Retry failed" })).toBeTruthy();
  });

  it("announces a non-empty route error without replacing it", async () => {
    const message =
      "PayPal Emulator has no stored delivery with id evt_synthetic.";
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message }), { status: 404 }),
    );
    await openDrawer(event());

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(message),
    );
  });

  it("announces what the app rejected and how to retry it", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: false }), { status: 200 }),
    );
    await openDrawer(event());

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "Your app rejected this webhook event. Check its handler, then retry the forward.",
      ),
    );
  });

  it("announces the affected event and next step after a network failure", async () => {
    fetchMock.mockRejectedValue(new Error("synthetic network failure"));
    await openDrawer(event());

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        `PayPal Emulator could not retry this webhook event. ${DEV_SERVER_NEXT_STEP}`,
      ),
    );
  });

  it("keeps retry disabled and says why on a refused delivery", async () => {
    await openDrawer(
      event({
        status: "BLOCKED",
        verification: "failed",
        blockReason: "signature-failed",
      }),
    );

    const retry = screen.getByRole("button", { name: /Retry forward/ });
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(retry);
    expect(screen.getByText(/Retry is disabled/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A forged fault test (#359) WAS sent, once, on purpose, and the fault
  // panel above says so: the footer must not claim PayPal Emulator will not send it.
  it.each([
    ["a sent forged fault test", "FAILED", "tampered-body", /sent once/],
    ["a refused delivery", "BLOCKED", null, /will not send it to your app/],
  ] as const)(
    "explains the disabled retry truthfully for %s",
    async (_name, status, faultCase, footer) => {
      await openDrawer(
        event({
          status,
          verification: "failed",
          blockReason: "signature-failed",
          faultCase,
        }),
      );
      const retry = screen.getByRole("button", { name: /Retry forward/ });
      expect(retry.getAttribute("aria-disabled")).toBe("true");
      expect(screen.getByText(footer)).toBeTruthy();
      expect(
        screen.queryByText(
          status === "BLOCKED" ? /sent once/ : /will not send it to your app/,
        ),
      ).toBeNull();
    },
  );

  it("offers re-verify, not retry, on a held delivery", async () => {
    await openDrawer(event({ verification: "verification-pending" }));

    expect(screen.getByTestId("reverify-button")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Retry forward/ })).toBeNull();
  });
});

describe("the re-verify button's failure feedback", () => {
  const held = () => event({ verification: "verification-pending" });

  /** Open a held delivery and press re-verify; `answer` is what fetch does. */
  async function reverifyWith(answer: Response | Error) {
    if (answer instanceof Error) fetchMock.mockRejectedValue(answer);
    else fetchMock.mockResolvedValue(answer);
    await openDrawer(held());
    fireEvent.click(screen.getByTestId("reverify-button"));
  }

  it("announces a non-empty route message without replacing it", async () => {
    const message =
      "Re-verification asks PayPal directly, so it needs a saved sandbox profile and an online mode.";
    await reverifyWith(
      new Response(JSON.stringify({ message, detail: "unused" }), {
        status: 409,
      }),
    );

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(message),
    );
    expect(
      screen.getByText(/manual retry can never stand in for verification/),
    ).toBeTruthy();
  });

  it("announces the actionable fallback when message and detail are empty", async () => {
    await reverifyWith(
      new Response(JSON.stringify({ message: "", detail: "" }), {
        status: 503,
      }),
    );

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "PayPal gave no answer about this held webhook event's signature, so it stays held and is not forwarded. Re-verify again, or wait for PayPal to redeliver it.",
      ),
    );
  });

  it("announces the affected verification and next step after a network failure", async () => {
    await reverifyWith(new Error("synthetic network failure"));

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        `PayPal Emulator could not re-verify this held webhook event's signature. ${DEV_SERVER_NEXT_STEP}`,
      ),
    );
  });

  it("keeps focus on the busy button and asks PayPal once for two presses", async () => {
    let resolveAnswer: (res: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveAnswer = resolve;
        }),
    );
    await openDrawer(held());
    const reverify = screen.getByTestId("reverify-button");
    reverify.focus();

    fireEvent.click(reverify);

    expect(reverify.textContent).toContain("Asking PayPal…");
    expect(reverify.hasAttribute("disabled")).toBe(false);
    expect(reverify.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(reverify);
    fireEvent.click(reverify);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAnswer(new Response(JSON.stringify({}), { status: 503 }));
    });
    await waitFor(() =>
      expect(reverify.textContent).toContain("Re-verify signature"),
    );
    expect(reverify.getAttribute("aria-disabled")).toBeNull();
    expect(document.activeElement).toBe(reverify);
  });
});

describe("the re-verify outcome once PayPal settles the delivery", () => {
  const held = () => event({ verification: "verification-pending" });
  const detail = "PayPal rejected the verification request itself.";

  // Each row is a settled answer: the reload after re-verify returns an event
  // that is no longer held, so the footer leaves the re-verify branch (#651).
  it.each([
    {
      settled: "verified and forwarded",
      answer: { verification: "verified", forwarded: true },
      reloaded: event({ verification: "verified" }),
      text: "Verified by PayPal and forwarded to your app.",
    },
    {
      settled: "verified, not forwarded",
      answer: { verification: "verified", forwarded: false },
      reloaded: event({ verification: "verified", status: "PENDING" }),
      text: "Verified by PayPal.",
    },
    {
      settled: "failed",
      answer: { verification: "failed", blockReason: "signature-failed" },
      reloaded: event({
        verification: "failed",
        status: "BLOCKED",
        blockReason: "signature-failed",
      }),
      text: "PayPal says this signature does NOT verify. Not forwarded.",
    },
    {
      settled: "unverified, with only a detail",
      answer: { verification: "unverified", detail },
      reloaded: event({
        verification: "unverified",
        status: "BLOCKED",
        blockReason: "unverified-tunnel",
      }),
      text: detail,
    },
  ])(
    "keeps the $settled outcome in the same live region after the footer swaps",
    async ({ answer, reloaded, text }) => {
      await openDrawer(held());
      // The live region exists before the answer does, so the answer is
      // announced as a change to it.
      const status = screen.getByRole("status");
      actions.detail.mockResolvedValue(reloaded);
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(answer), { status: 200 }),
      );
      const reverify = screen.getByTestId("reverify-button");
      reverify.focus();

      fireEvent.click(reverify);

      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /Retry forward/ }),
        ).toBeTruthy(),
      );
      expect(actions.detail).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("reverify-button")).toBeNull();
      expect(screen.getByRole("status")).toBe(status);
      expect(status.textContent).toBe(text);
      // The swap keeps the one footer button, focus included: a remount, or
      // a refused retry that turned `disabled`, would drop it out of the
      // dialog (#738).
      const retry = screen.getByRole("button", { name: /Retry forward/ });
      expect(retry).toBe(reverify);
      expect(retry.hasAttribute("disabled")).toBe(false);
      expect(document.activeElement).toBe(retry);
    },
  );

  it("does not bring the outcome back once the retry banner resets", async () => {
    await openDrawer(held());
    actions.detail.mockResolvedValue(event({ verification: "verified" }));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ verification: "verified" }), {
        status: 200,
      }),
    );
    fireEvent.click(screen.getByTestId("reverify-button"));
    const retry = await screen.findByRole("button", { name: /Retry forward/ });
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Verified by PayPal.");

    // The retry banner resets to idle after 3s. Only then would a re-verify
    // answer left in state reappear, so the clock has to reach that reset.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
      fireEvent.click(retry);
      await waitFor(() =>
        expect(status.textContent).toBe(
          "Recorded. The newest attempt is at the bottom of the timeline.",
        ),
      );

      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(
        screen.getByRole("button", { name: /Retry forward/ }),
      ).toBeTruthy();
      expect(status.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("opening a deep-linked event (#923)", () => {
  it("renders the event the server read in its first paint, without fetching", () => {
    render(
      <EventDrawer
        eventId="WH-TEST-1"
        initialEvent={event()}
        onClose={() => {}}
        overrideActive={false}
      />,
    );

    // Synchronous: no await, because there is no round trip to wait for.
    expect(screen.getByText(/Delivery attempts \(/)).toBeTruthy();
    expect(screen.queryByText("Loading event…")).toBeNull();
    expect(actions.detail).not.toHaveBeenCalled();
  });

  it("says the event could not be loaded when the server found nothing, without fetching", () => {
    render(
      <EventDrawer
        eventId="WH-GONE"
        initialEvent={null}
        onClose={() => {}}
        overrideActive={false}
      />,
    );

    expect(screen.getByText(/This event could not be loaded/)).toBeTruthy();
    expect(screen.queryByText("Loading event…")).toBeNull();
    expect(actions.detail).not.toHaveBeenCalled();
  });

  it("still fetches an event the server did not read, showing the loading state until it lands", async () => {
    actions.detail.mockResolvedValue(event());
    render(
      <EventDrawer
        eventId="WH-TEST-1"
        onClose={() => {}}
        overrideActive={false}
      />,
    );

    expect(screen.getByText("Loading event…")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByText(/Delivery attempts \(/)).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledTimes(1);
    expect(actions.detail).toHaveBeenCalledWith("WH-TEST-1");
  });

  it("re-reads a seeded event after a retry, so the new attempt still shows", async () => {
    actions.detail.mockResolvedValue(
      event({ attempts: [attempt(), attempt({ httpStatus: 500 })] }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    render(
      <EventDrawer
        eventId="WH-TEST-1"
        initialEvent={event()}
        onClose={() => {}}
        overrideActive={false}
      />,
    );
    expect(screen.getByText("Delivery attempts (1)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));
    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (2)")).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledTimes(1);
  });

  it("server-renders a seeded event in full, marked not yet hydrated", () => {
    const html = renderToString(
      <EventDrawer
        eventId="WH-TEST-1"
        initialEvent={event()}
        onClose={() => {}}
        overrideActive={false}
      />,
    );

    // The content is in the HTML the navigation loads, with no loading
    // state, and the dialog says its handlers are not live yet: the e2e
    // suite waits for `data-hydrated="true"` before it presses anything.
    expect(html).toContain("Delivery attempts");
    expect(html).toContain("Retry forward");
    expect(html).not.toContain("Loading event…");
    expect(html).toContain('data-hydrated="false"');
  });

  it("marks the dialog hydrated once React has taken it over, and then answers Escape", () => {
    const onClose = vi.fn();
    render(
      <EventDrawer
        eventId="WH-TEST-1"
        initialEvent={event()}
        onClose={onClose}
        overrideActive={false}
      />,
    );

    // "true" is a promise that a press now lands: openWebhookEvent
    // (e2e/support/webhook-drawer.ts) waits for it and then presses Escape,
    // so the attribute alone proves nothing. The listener has to be live.
    expect(screen.getByRole("dialog").getAttribute("data-hydrated")).toBe(
      "true",
    );
    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hydrates the server's markup without a mismatch and answers Escape once it says so", async () => {
    const onClose = vi.fn();
    const drawer = (
      <EventDrawer
        eventId="WH-TEST-1"
        initialEvent={event()}
        onClose={onClose}
        overrideActive={false}
      />
    );
    // The path a deep link takes: the server's HTML first, then React
    // taking it over, rather than a client render that was never "false".
    const container = document.createElement("div");
    container.innerHTML = renderToString(drawer);
    document.body.appendChild(container);
    // Hydration adopts the server's nodes, so this element is the one React
    // marks hydrated.
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("data-hydrated")).toBe("false");

    const errors: string[] = [];
    let root: Root | undefined;
    await act(async () => {
      root = hydrateRoot(container, drawer, {
        onRecoverableError: (error) => errors.push(String(error)),
      });
    });
    try {
      expect(errors).toEqual([]);
      expect(dialog?.getAttribute("data-hydrated")).toBe("true");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      // The seed held: hydration did not fall back to a fetch.
      expect(actions.detail).not.toHaveBeenCalled();
    } finally {
      act(() => root?.unmount());
      container.remove();
    }
  });
});

describe("the commits that open and close the drawer (#1367)", () => {
  it("closes on an Escape pressed in the commit that first shows it, still loading", async () => {
    // A feed row opens the drawer by pushing ?event=, which the App Router
    // applies inside startTransition, and React yields to the browser, which
    // may paint, before it runs a transition's passive effects. So the drawer
    // can be on screen before any useEffect of its own has run, and a key
    // pressed then has to find the Escape listener already installed.
    // Rendered outside act on purpose: act flushes passive effects before it
    // returns, which would close the very gap this test presses into.
    const detail = Promise.withResolvers<WebhookEvent | null>();
    actions.detail.mockReturnValue(detail.promise);
    const onClose = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    // A MutationObserver callback is a microtask, so it runs once the commit
    // that inserted the dialog has finished and before the scheduler task
    // that flushes the transition's passive effects.
    const arrival = Promise.withResolvers<string | null>();
    const observer = new MutationObserver(() => {
      const dialog = container.querySelector('[role="dialog"]');
      if (!dialog) return;
      observer.disconnect();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      arrival.resolve(dialog.getAttribute("aria-label"));
    });
    observer.observe(container, { childList: true });
    // Without a bound, a dialog that never arrives would fail as a vitest
    // timeout that names nothing.
    const neverInserted = Promise.withResolvers<never>();
    const giveUp = setTimeout(
      () => neverInserted.reject(new Error("the dialog was never inserted")),
      1000,
    );
    try {
      startTransition(() =>
        root.render(
          <EventDrawer
            eventId="WH-TEST-1"
            onClose={onClose}
            overrideActive={false}
          />,
        ),
      );
      // The loading state, as in every e2e failure the issue logged.
      expect(await Promise.race([arrival.promise, neverInserted.promise])).toBe(
        "Webhook event details",
      );
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      clearTimeout(giveUp);
      observer.disconnect();
      act(() => root.unmount());
      container.remove();
    }
  });

  it("hands focus back to the opener after a close that began with focus outside the dialog", () => {
    // A click on the backdrop moves focus to the page's <main> before the
    // drawer closes, and React ends the closing commit by focusing again
    // whatever held focus when that commit began. A focus() made from inside
    // the commit, by a layout effect's cleanup, lost to it: the opener got
    // focus and <main> took it straight back.
    actions.detail.mockReturnValue(
      Promise.withResolvers<WebhookEvent | null>().promise,
    );
    function Page({ open }: { open: boolean }) {
      return (
        <main tabIndex={-1}>
          <button type="button">Inspect the row</button>
          {open && (
            <EventDrawer
              eventId="WH-TEST-1"
              onClose={() => {}}
              overrideActive={false}
            />
          )}
        </main>
      );
    }
    const { rerender } = render(<Page open={false} />);
    const opener = screen.getByRole("button", { name: "Inspect the row" });
    opener.focus();
    rerender(<Page open />);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Close event details" }),
    );

    screen.getByRole("main").focus();
    rerender(<Page open={false} />);

    expect(document.activeElement).toBe(opener);
  });

  it("leaves focus where the reader is and closes through the new onClose when the parent passes a new one (#1408)", async () => {
    // The listener's effect re-runs on a new `onClose` identity. Focusing
    // Close lives in its own mount-only effect so that re-run cannot pull
    // focus off the control the reader is on.
    actions.detail.mockResolvedValue(event());
    function Page({ open, onClose }: { open: boolean; onClose: () => void }) {
      return (
        <main>
          <button type="button">Inspect the row</button>
          {open && (
            <EventDrawer
              eventId="WH-TEST-1"
              onClose={onClose}
              overrideActive={false}
            />
          )}
        </main>
      );
    }
    const first = vi.fn();
    const { rerender } = render(<Page open={false} onClose={first} />);
    const opener = screen.getByRole("button", { name: "Inspect the row" });
    opener.focus();
    rerender(<Page open onClose={first} />);
    await waitFor(() =>
      expect(screen.getByText(/Delivery attempts \(/)).toBeTruthy(),
    );
    const dialog = screen.getByRole("dialog");
    const close = screen.getByRole("button", { name: "Close event details" });
    const control = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b !== close && !b.disabled,
    );
    if (!control) throw new Error("the drawer has no control besides Close");
    control.focus();
    expect(document.activeElement).toBe(control);

    const next = vi.fn();
    rerender(<Page open onClose={next} />);

    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(next).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    rerender(<Page open={false} onClose={next} />);
    expect(document.activeElement).toBe(opener);
  });
});
