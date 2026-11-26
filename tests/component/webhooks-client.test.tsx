/**
 * The Webhooks page's client root and the `?event=` deep link (#923).
 *
 * The page reads a deep-linked event on the server and the client hands that
 * copy to the drawer, so the first open paints without a fetch. The copy is
 * as old as the page load, so it serves that first open and no other: once
 * the drawer closes, opening the row again fetches, as every open from the
 * feed does. Otherwise a Retry forward in the deep-linked drawer, a close and
 * a reopen before the page refresh lands would show the attempt list from
 * before the retry (review of #1332).
 *
 * The drawer's own tests (webhook-drawer.test.tsx) cannot see this: which
 * copy the drawer gets is decided here. The seams are the same ones they
 * mock, `getWebhookEventDetail` and `fetch`.
 *
 * The open drawer is `?event=` itself (#1261), so the navigation double
 * below answers useSearchParams from the jsdom URL and re-renders on every
 * history write, as the App Router does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { WebhookDeliveryAttempt, WebhookEvent } from "@/types";
import { WebhooksClient } from "@/components/dashboard/webhooks";

const routing = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
vi.mock("next/navigation", async () => {
  // vi.mock is hoisted above this file's imports, so the factory loads React
  // itself, as Vitest's docs prescribe for a factory that needs a module.
  const { useMemo, useSyncExternalStore } = await import("react");
  function subscribe(notify: () => void): () => void {
    routing.listeners.add(notify);
    window.addEventListener("popstate", notify);
    return () => {
      routing.listeners.delete(notify);
      window.removeEventListener("popstate", notify);
    };
  }
  return {
    useRouter: () => ({ refresh: vi.fn() }),
    useSearchParams: () => {
      const search = useSyncExternalStore(
        subscribe,
        () => window.location.search,
      );
      return useMemo(() => new URLSearchParams(search), [search]);
    },
  };
});

const actions = vi.hoisted(() => ({ detail: vi.fn() }));
vi.mock("@/app/actions/webhook", () => ({
  getWebhookEventDetail: actions.detail,
  createWebhookEndpoint: vi.fn(),
  updateWebhookEndpointEvents: vi.fn(),
}));
vi.mock("@/app/actions/fixtures", () => ({ exportFixtureLibrary: vi.fn() }));

const ID = "WH-TEST-1";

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
    id: ID,
    type: "PAYMENT.CAPTURE.COMPLETED",
    status: "DELIVERED",
    resourceId: "CAP-TEST-1",
    resourceType: "capture",
    verification: "verified",
    processed: true,
    timestamp: "2026-09-01T12:00:00.000Z",
    retries: 0,
    payload: { id: ID, event_type: "PAYMENT.CAPTURE.COMPLETED" },
    attempts: [attempt()],
    ...over,
  };
}

/**
 * Render the client as the page renders it for `url`'s query: the page reads
 * `?event=` for its seed, so a deep link's URL names the seeded id unless a
 * test says otherwise.
 */
function renderClient({
  initialEventId = null,
  initialEvent,
  url = initialEventId ? `?event=${initialEventId}` : "",
}: {
  initialEventId?: string | null;
  initialEvent?: WebhookEvent | null;
  url?: string;
} = {}) {
  window.history.replaceState(null, "", `/dashboard/webhooks${url}`);
  render(
    <WebhooksClient
      coverage={null}
      // The feed's rows are payload-free summaries; a full event is one too.
      events={[event()]}
      total={1}
      page={1}
      pageSize={20}
      endpoints={[]}
      trackedEventTypes={[]}
      stats={{
        delivered: 1,
        deliveredSamples: 0,
        failed: 0,
        blocked: 0,
        heldForVerification: 0,
        acceptanceRate: null,
        acceptanceOf: 0,
        acceptanceNoAnswer: 0,
        seededSamples: 0,
      }}
      overrideActive={false}
      activeTunnelWebhookId={null}
      onDeleteEndpoint={vi.fn()}
      initialEventId={initialEventId}
      initialEvent={initialEvent}
    />,
  );
}

const closeDrawer = () =>
  fireEvent.click(
    screen.getAllByRole("button", { name: "Close event details" })[0]!,
  );
const openRow = () =>
  fireEvent.click(
    screen.getByRole("row", {
      name: `Inspect PAYMENT.CAPTURE.COMPLETED event ${ID}`,
    }),
  );

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  actions.detail.mockReset();
  // jsdom fires popstate on a traversal but nothing on a write; the App
  // Router re-renders useSearchParams on both.
  const history = window.history;
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  const notify = () => routing.listeners.forEach((listener) => listener());
  vi.spyOn(history, "pushState").mockImplementation((...args) => {
    push(...args);
    notify();
  });
  vi.spyOn(history, "replaceState").mockImplementation((...args) => {
    replace(...args);
    notify();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the deep-linked event's server copy", () => {
  it("opens the deep link on the server's copy, without fetching", () => {
    renderClient({ initialEventId: ID, initialEvent: event() });

    expect(screen.getByText("Delivery attempts (1)")).toBeTruthy();
    expect(actions.detail).not.toHaveBeenCalled();
  });

  it("fetches the deep-linked row when it is opened again after a close", async () => {
    actions.detail.mockResolvedValue(event());
    renderClient({ initialEventId: ID, initialEvent: event() });

    closeDrawer();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The landed drawer closes in place: popping would leave the page.
    expect(window.location.search).toBe("");
    openRow();
    expect(window.location.search).toBe(`?event=${ID}`);

    expect(screen.getByText("Loading event…")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (1)")).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledOnce();
    expect(actions.detail).toHaveBeenCalledWith(ID);
  });

  it("shows the retried attempt on a reopen, not the copy from before the retry", async () => {
    // The server read one attempt; the retry adds the second.
    const retried = event({
      attempts: [attempt(), attempt({ httpStatus: 500 })],
    });
    actions.detail.mockResolvedValue(retried);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    renderClient({ initialEventId: ID, initialEvent: event() });

    fireEvent.click(screen.getByRole("button", { name: /Retry forward/ }));
    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (2)")).toBeTruthy(),
    );
    // Closed and reopened before the page refresh replaced the server copy.
    closeDrawer();
    openRow();

    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (2)")).toBeTruthy(),
    );
    expect(screen.queryByText("Delivery attempts (1)")).toBeNull();
    expect(actions.detail).toHaveBeenCalledTimes(2);
  });

  it("fetches the deep-linked row on a reopen when the server found nothing for it", async () => {
    // `null` is the server saying the id names no event; a later open asks
    // again rather than repeating that answer.
    actions.detail.mockResolvedValue(event());
    renderClient({ initialEventId: ID, initialEvent: null });
    expect(screen.getByText(/This event could not be loaded/)).toBeTruthy();

    closeDrawer();
    openRow();

    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (1)")).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledOnce();
  });

  it("fetches a row opened with no deep link", async () => {
    actions.detail.mockResolvedValue(event());
    renderClient();
    expect(screen.queryByRole("dialog")).toBeNull();

    openRow();

    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (1)")).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledOnce();
  });

  it("boundary: fetches when the URL names an id the page did not read", async () => {
    // The URL moved on (a sidebar link's router.push) before the page's
    // render for it landed: the seed belongs to another id.
    actions.detail.mockResolvedValue(event());
    renderClient({
      initialEventId: "WH-PAGE-READ",
      initialEvent: event({ id: "WH-PAGE-READ" }),
      url: `?event=${ID}`,
    });

    expect(screen.getByText("Loading event…")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByText("Delivery attempts (1)")).toBeTruthy(),
    );
    expect(actions.detail).toHaveBeenCalledWith(ID);
  });

  it("boundary: a whitespace-padded deep link opens on the page's copy of the trimmed id", () => {
    // The page trims `?event=` (firstParam) before it reads the event, so
    // the drawer must name the same id for the seed to reach it.
    renderClient({
      initialEventId: ID,
      initialEvent: event(),
      url: `?event=%20${ID}%20`,
    });

    expect(screen.getByText("Delivery attempts (1)")).toBeTruthy();
    expect(actions.detail).not.toHaveBeenCalled();
  });
});
