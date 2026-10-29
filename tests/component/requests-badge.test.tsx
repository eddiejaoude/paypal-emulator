/**
 * The rail's two count badges, drawn by `NavRow` in components/layout/sidebar.
 *
 * The API Requests row is the second badged row PayPal Emulator has ever had, and
 * adding it is what turned the badge's wording from a constant into a prop:
 * the chip used to say "items since you last opened Activity" and " unseen"
 * no matter which row it sat on, so a requests count would have described
 * itself as activity to a screen reader. Both rows are asserted here, in the
 * same file, because the failure being defended against is the two of them
 * saying the same thing.
 *
 * The whole rail is rendered rather than a stand-in for it: the badge is only
 * correct if it reaches the right row in the Observe list, and a copy of
 * `NavRow` in a test would prove neither. Everything mocked here is a seam
 * the rail merely passes through: the router, the environment toggle's Server
 * Actions, and `fetch`, which is how the live count arrives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";
import { Sidebar } from "@/components/layout/sidebar";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/app/actions/sync", () => ({
  switchToSandbox: vi.fn(),
  loadMockData: vi.fn(),
  syncAll: vi.fn(),
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The rail as the dashboard layout mounts it, with both counts server-rendered
 * and Observe open, as a developer who unfolded it would see it. What the
 * folded heading repeats is tests/component/nav-fold.test.tsx's subject.
 */
function rail(
  activityUnseen: number,
  requestsUnseen: number,
  liveFeed = { unseen: 0, unseenRequests: 0 },
) {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    if (String(input) === "/api/paypal-emulator/health") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            pass: 8,
            warn: 0,
            fail: 0,
            overallStatus: "pass",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(
      feedResponse(liveFeed.unseen, liveFeed.unseenRequests),
    );
  });
  return render(
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <Sidebar
            environment="offline"
            credentialState="none"
            healthContextKey="offline:none"
            activityItems={[]}
            activityUnseen={activityUnseen}
            requestsUnseen={requestsUnseen}
            initialOpenNavGroups={["Observe"]}
          />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>,
  );
}

/** An answer from /api/paypal-emulator/activity, which carries both counts. */
function feedResponse(unseen: number, unseenRequests: number): Response {
  return new Response(JSON.stringify({ items: [], unseen, unseenRequests }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The link's accessible name, as a pattern rather than a string: the badge is
 * three nodes (label, number, word), and jsdom's name computation joins them
 * with no separator where a browser's inserts one. The claim being made is
 * about the ORDER and the words, which both agree on.
 */
function linkName(label: string, count: string, word: string): RegExp {
  return new RegExp(`^${label}\\s*${count.replace("+", "\\+")}\\s*${word}$`);
}

describe("the API Requests badge", () => {
  it("shows the count, and names it as its own thing", () => {
    rail(0, 5);

    // The accessible name is the assertion, not the digit: a bare "5" beside
    // a link label is not a sentence anyone can act on.
    expect(
      screen.getByRole("link", { name: linkName("API Requests", "5", "new") }),
    ).toBeTruthy();
    expect(
      screen.getByTitle(
        "5 requests recorded since you last opened API Requests",
      ),
    ).toBeTruthy();
  });

  it("counts one request in the singular", () => {
    rail(0, 1);

    expect(
      screen.getByTitle(
        "1 request recorded since you last opened API Requests",
      ),
    ).toBeTruthy();
  });

  it("renders nothing at all at zero, not an empty chip", () => {
    rail(0, 0);

    const link = screen.getByRole("link", { name: "API Requests" });
    // Nothing left over: no stray space, no bordered box with no number in
    // it, and nothing for a screen reader to read after the label.
    expect(link.textContent).toBe("API Requests");
    expect(
      screen.queryByTitle(/recorded since you last opened API Requests/),
    ).toBeNull();
  });

  it("stops at 99+, and still says how many in the tooltip", () => {
    // Three digits push the label out of a 14rem rail; the exact number is
    // still worth having on hover.
    rail(0, 150);

    expect(
      screen.getByRole("link", {
        name: linkName("API Requests", "99+", "new"),
      }),
    ).toBeTruthy();
    expect(
      screen.getByTitle(
        "150 requests recorded since you last opened API Requests",
      ),
    ).toBeTruthy();
  });

  it("clears when the page says it has been seen, without a navigation", async () => {
    // The API Requests page moved its watermark and dispatched the event; the
    // rail refetches the one feed answer and the chip goes away, while the
    // reader is still on the page that cleared it.
    rail(0, 3, { unseen: 0, unseenRequests: 0 });
    expect(
      screen.getByRole("link", { name: linkName("API Requests", "3", "new") }),
    ).toBeTruthy();

    fireEvent(window, new Event("paypal:requests-seen"));

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "API Requests" })).toBeTruthy(),
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/paypal-emulator/activity", {
      cache: "no-store",
    });
  });

  it("arrives on the same answer as the activity count", async () => {
    // One subscription, two badges: a sync that records requests AND ingests
    // feed items updates both rows from a single fetch.
    rail(0, 0, { unseen: 2, unseenRequests: 7 });

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() =>
      expect(
        screen.getByRole("link", {
          name: linkName("API Requests", "7", "new"),
        }),
      ).toBeTruthy(),
    );
    expect(
      screen.getByRole("link", { name: linkName("Activity", "2", "unseen") }),
    ).toBeTruthy();
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => String(input) === "/api/paypal-emulator/activity",
      ),
    ).toHaveLength(1);
  });

  it("leaves Activity's own wording alone", () => {
    // The regression that parameterising the chip could have caused: one
    // row's words on the other row.
    rail(2, 4);

    expect(
      screen.getByTitle("2 items since you last opened Activity"),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: linkName("Activity", "2", "unseen") }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: linkName("API Requests", "4", "new") }),
    ).toBeTruthy();
  });
});

describe("marking the API Requests page seen", () => {
  it("posts to its own endpoint and tells the rail", async () => {
    // The other half of the clearing path: the page's marker. Its endpoint
    // and its event are what the rail's listener above is waiting for, and
    // they must be the requests pair, not Activity's.
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    const seen = vi.fn();
    window.addEventListener("paypal:requests-seen", seen);

    render(<SeenMarker surface="requests" />);

    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/paypal-emulator/requests/seen",
      {
        method: "POST",
      },
    );
    window.removeEventListener("paypal:requests-seen", seen);
  });

  it("marks again when a sync lands while the page is on screen", async () => {
    // Requests recorded while the developer is looking at the table are not
    // unseen. A background tab deliberately does not mark, which is why this
    // reads visibilityState rather than marking on every sync.
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    render(<SeenMarker surface="requests" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    fireEvent(window, new Event("paypal:synced"));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
