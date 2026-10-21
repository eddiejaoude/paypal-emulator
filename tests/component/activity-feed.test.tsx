/**
 * `components/layout/activity-feed` — the rail's live feed and the unseen
 * badge beside it (#146, #182).
 *
 * The panel is the one surface that has to tell three states apart, and it
 * used to tell two: a feed with nothing in it, a feed the store could not be
 * read for, and a feed whose refresh hit a network blip. Until #182 the
 * middle one drew "No recent activity." over a broken store, which reads as
 * "nothing happened" — the opposite of what happened.
 *
 * The seam is `fetch`, because the hook's whole job is to turn one
 * `/api/studio/activity` answer into the items and the count together. The
 * events are dispatched on `window` for real, since that is how the header's
 * SSE listener and the Activity page reach this hook: it subscribes to
 * `paypal:synced` and `paypal:activity-seen` and to nothing else, and it
 * fetches nothing on mount because the layout already rendered these rows.
 *
 * `fmtRelativeTime` is asserted through the rendered `<time>` rather than
 * directly: its default clock read only belongs in the post-hydration render,
 * and the element is what a reader sees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ActivityFeed, useActivity } from "@/components/layout/activity-feed";
import type { ActivityItem } from "@/types";

/** One feed row, as /api/studio/activity returns it. */
function item(over: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: "evt-1",
    kind: "webhook",
    label: "PAYMENT.CAPTURE.COMPLETED",
    sub: "WH-1",
    href: "/dashboard/webhooks",
    timestamp: new Date(Date.now() - 3 * 60_000).toISOString(),
    status: "ok",
    ...over,
  };
}

const fetchMock = vi.fn();

/**
 * The rail, reduced to the two things that read one answer: the badge on the
 * Activity nav row and the panel below it. They are 100 lines apart in
 * sidebar.tsx and they must never disagree, which is why one hook owns both.
 */
function Rail({ items, unseen }: { items: ActivityItem[]; unseen: number }) {
  // The requests count travels on the same answer and is drawn on another
  // nav row; tests/component/requests-badge.test.tsx is what asserts it.
  const feed = useActivity(items, unseen, 0);
  return (
    <>
      <p>unseen: {feed.unseen}</p>
      <ActivityFeed items={feed.items} unavailable={feed.unavailable} />
    </>
  );
}

/** An answer from /api/studio/activity. */
function feedResponse(items: ActivityItem[], unseen: number): Response {
  return new Response(JSON.stringify({ items, unseen, unseenRequests: 0 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the feed's three states", () => {
  it("lists the rows the server rendered, and fetches nothing on mount", () => {
    render(<Rail items={[item()]} unseen={1} />);

    expect(
      screen.getByRole("link", { name: /PAYMENT\.CAPTURE\.COMPLETED/ }),
    ).toBeTruthy();
    expect(screen.getByText("unseen: 1")).toBeTruthy();
    // The layout already rendered these items (#94): a fetch here would be a
    // second read of the same feed on every page load.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says the feed is empty when it is empty", () => {
    render(<Rail items={[]} unseen={0} />);

    expect(screen.getByText("No recent activity.")).toBeTruthy();
    expect(screen.queryByLabelText("Recent activity")).toBeNull();
  });

  it("says the feed is unavailable when the store cannot be read", async () => {
    // The route answers 500 { name: "STUDIO_STORE_UNAVAILABLE" }. The
    // distinction being defended: unavailable is NOT empty.
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    render(<Rail items={[]} unseen={0} />);

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() =>
      expect(screen.getByText("Activity unavailable.")).toBeTruthy(),
    );
    expect(screen.queryByText("No recent activity.")).toBeNull();
  });

  it("hides the rows it has when the store answers 500", async () => {
    // The precedence in the panel: `unavailable` wins over having rows.
    // Deliberate, and it is the honest answer: the rows on screen were read
    // before the store broke, so continuing to draw them under a heading
    // that says nothing would present stale data as current. Pinned because
    // the branch below it (a rejected fetch KEEPS the rows) is the opposite
    // decision, and nothing else says which case gets which.
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    render(<Rail items={[item()]} unseen={1} />);
    expect(
      screen.getByRole("link", { name: /PAYMENT\.CAPTURE\.COMPLETED/ }),
    ).toBeTruthy();

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() =>
      expect(screen.getByText("Activity unavailable.")).toBeTruthy(),
    );
    expect(screen.queryByText(/PAYMENT\.CAPTURE\.COMPLETED/)).toBeNull();
    expect(screen.queryByLabelText("Recent activity")).toBeNull();
  });
});

describe("the live refresh", () => {
  it("replaces the rows and the count together on paypal:synced", async () => {
    fetchMock.mockResolvedValue(
      feedResponse(
        [item({ id: "evt-2", label: "CHECKOUT.ORDER.APPROVED" })],
        4,
      ),
    );
    render(<Rail items={[item()]} unseen={1} />);

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() => expect(screen.getByText("unseen: 4")).toBeTruthy());
    // One answer, one endpoint: the badge and the list cannot disagree.
    expect(
      screen.getByRole("link", { name: /CHECKOUT\.ORDER\.APPROVED/ }),
    ).toBeTruthy();
    expect(screen.queryByText(/PAYMENT\.CAPTURE\.COMPLETED/)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/studio/activity", {
      cache: "no-store",
    });
  });

  it("clears the badge on paypal:activity-seen, without a navigation", async () => {
    // The Activity page moved the watermark and says so; the badge has to
    // follow without a reload, because the reader is looking at both.
    fetchMock.mockResolvedValue(feedResponse([item()], 0));
    render(<Rail items={[item()]} unseen={6} />);

    fireEvent(window, new Event("paypal:activity-seen"));

    await waitFor(() => expect(screen.getByText("unseen: 0")).toBeTruthy());
  });

  it("keeps the rows on a network blip, and does not accuse the store", async () => {
    // A rejected fetch is a transient failure, not a broken store: the rows
    // stay and nothing is said. The boundary against the 500 case above.
    fetchMock.mockRejectedValue(new Error("network down"));
    render(<Rail items={[item()]} unseen={2} />);

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.getByText("unseen: 2")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /PAYMENT\.CAPTURE\.COMPLETED/ }),
    ).toBeTruthy();
    expect(screen.queryByText("Activity unavailable.")).toBeNull();
  });

  it("recovers: a good answer after a 500 puts the rows back", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    render(<Rail items={[]} unseen={0} />);

    fireEvent(window, new Event("paypal:synced"));
    await waitFor(() =>
      expect(screen.getByText("Activity unavailable.")).toBeTruthy(),
    );

    fetchMock.mockResolvedValueOnce(feedResponse([item()], 1));
    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() => expect(screen.getByText("unseen: 1")).toBeTruthy());
    expect(screen.queryByText("Activity unavailable.")).toBeNull();
  });

  it("stops listening when the rail unmounts", () => {
    fetchMock.mockResolvedValue(feedResponse([item()], 1));
    const view = render(<Rail items={[]} unseen={0} />);

    view.unmount();
    fireEvent(window, new Event("paypal:synced"));

    // Synchronous on purpose: the listener calls `fetch` before its first
    // await, so if it were still registered the call would already be
    // recorded here. A `waitFor` around a negative assertion resolves on its
    // first tick and proves nothing a plain expect does not.
    //
    // A listener left behind is a fetch per sync for the rest of the session,
    // against a tree that no longer exists.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("adopts freshly server-rendered rows without a remount", async () => {
    // A Server Action's revalidation re-renders the layout with new props
    // while this tree stays mounted. Seeding state from props alone left the
    // rail showing the previous feed.
    const view = render(<Rail items={[item()]} unseen={1} />);

    view.rerender(
      <Rail
        items={[item({ id: "evt-3", label: "BILLING.SUBSCRIPTION.CANCELLED" })]}
        unseen={0}
      />,
    );

    expect(
      screen.getByRole("link", { name: /BILLING\.SUBSCRIPTION\.CANCELLED/ }),
    ).toBeTruthy();
    expect(screen.getByText("unseen: 0")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("how long ago each row was", () => {
  // A frozen clock, because `fmtRelativeTime` reads `Date.now()` at render while
  // the fixture below computes its timestamp from another read of it: on the live
  // clock every row is really "N plus a few milliseconds", and the case that
  // says it turns over AT each limit never lands on the limit. Only Date is
  // faked, so React's scheduling is untouched.
  const FROZEN = new Date("2026-05-01T12:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: FROZEN });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The `<time>` text for a row that happened `msAgo` milliseconds ago. */
  function ago(msAgo: number): string {
    const stamp = new Date(FROZEN.getTime() - msAgo).toISOString();
    const view = render(
      <Rail items={[item({ timestamp: stamp })]} unseen={0} />,
    );
    const text = view.container.querySelector("time")?.textContent ?? "";
    view.unmount();
    return text;
  }

  it("counts in minutes, then hours, then days, and turns over at each limit", () => {
    const minute = 60_000;
    const hour = 60 * minute;

    // Each pair is one side of a limit, and the frozen clock is what lets the
    // millisecond either side of it be asserted at all: the naive `<=` and
    // the wrong divisor both show up here and nowhere else.
    expect(ago(0)).toBe("Just now");
    expect(ago(minute - 1)).toBe("Just now");
    expect(ago(minute)).toBe("1m ago");
    expect(ago(59 * minute + 59_999)).toBe("59m ago");
    expect(ago(60 * minute)).toBe("1h ago");
    expect(ago(24 * hour - 1)).toBe("23h ago");
    expect(ago(24 * hour)).toBe("1d ago");
    expect(ago(9 * 24 * hour)).toBe("9d ago");
  });

  it("shows a future-dated row as Just now, never a negative age", () => {
    // The reader's clock behind the row's timestamp — client skew, or a
    // provider stamp a few minutes out — used to render "-Nm ago" (#487).
    // The clamp is fmtRelativeTime's own boundary: a non-positive age is
    // "Just now", and no string the row can print carries a minus sign.
    expect(ago(-60_000)).toBe("Just now");
    expect(ago(-9 * 24 * 60 * 60_000)).toBe("Just now");
  });

  it("carries the machine-readable instant alongside the words", () => {
    // The words are for the reader; the `dateTime` attribute is what
    // assistive tech and any parser read, so it stays the exact instant.
    const stamp = new Date(FROZEN.getTime() - 5 * 60_000).toISOString();
    render(<Rail items={[item({ timestamp: stamp })]} unseen={0} />);

    const time = screen.getByText("5m ago");
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("dateTime")).toBe(stamp);
  });
});

describe("a payment's detail line (#987)", () => {
  /** The row's second paragraph: the one under the label. */
  function detailLine(feedItem: ActivityItem): HTMLElement {
    render(<ActivityFeed items={[feedItem]} />);
    const row = within(
      screen.getByRole("list", { name: "Recent activity" }),
    ).getByRole("link");
    const line = row.querySelectorAll("p")[1];
    if (!(line instanceof HTMLElement)) throw new Error("no detail line");
    return line;
  }

  const payment = (amount: number, currency: string) =>
    item({
      kind: "payment",
      label: "ORD-1",
      sub: "priya.sharma",
      amount: { amount, currency },
      href: "/dashboard/payments",
    });

  it("reads as one line in dollars, with the cents", () => {
    expect(detailLine(payment(299, "USD")).textContent).toBe(
      "priya.sharma · $299.00",
    );
  });

  it("boundary, a non-USD payment reads in its own currency, never a dollar sign", () => {
    expect(detailLine(payment(129.5, "EUR")).textContent).toBe(
      "priya.sharma · €129.50",
    );
  });

  it("boundary, the amount sits outside the part a narrow row truncates", () => {
    const line = detailLine(payment(299, "USD"));
    const amount = within(line).getByTestId("activity-amount");
    expect(amount.closest(".truncate")).toBeNull();
    expect(
      within(line).getByText("priya.sharma").classList.contains("truncate"),
    ).toBe(true);
  });

  it("boundary, a row with no money is its detail alone, truncated whole", () => {
    const line = detailLine(item({ sub: "WH-1" }));
    expect(line.textContent).toBe("WH-1");
    expect(line.classList.contains("truncate")).toBe(true);
  });
});
