/**
 * The sidebar's example store status (#1030), in components/layout/sidebar.tsx.
 *
 * "Open example store" is offered on every install, and it opened a dead tab
 * whenever the store had not been started. So while the store does not
 * answer, the rail says so beside the link and names the command that starts
 * it; once it answers, the line goes away without a reload; and when PayPal Emulator
 * cannot say either way, the rail claims nothing.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";
import { Sidebar } from "@/components/layout/sidebar";
import {
  EXAMPLE_STORE_POLL_MS,
  EXAMPLE_STORE_RECHECK_MS,
} from "@/components/layout/example-store-status";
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

/** What GET /api/health/example-store answers next: a body, or a status. */
let store: { body: unknown; status: number };

/**
 * Every timer the page schedules, passed through to the real one. The hook
 * schedules its next check only after it has set its verdict, so a call with
 * one of its two delays is the signal that an answer has been read, and its
 * callback is the next check, run here on demand instead of after a wait.
 */
let timers: MockInstance<typeof window.setTimeout>;

beforeEach(() => {
  store = { body: { reachable: false }, status: 200 };
  timers = vi.spyOn(window, "setTimeout");
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const path = String(input);
      const [body, status] =
        path === "/api/health/example-store"
          ? [store.body, store.status]
          : path === "/api/paypal-emulator/health"
            ? [{ pass: 1, warn: 0, fail: 0, overallStatus: "pass" }, 200]
            : [{ items: [], unseen: 0, unseenRequests: 0 }, 200];
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Wait until the hook has read `count` store answers, then return the
 * scheduled next check and the delay it was given.
 */
async function checksRead(
  count: number,
): Promise<{ next: () => void; delayMs: number | undefined }> {
  const scheduled = () =>
    timers.mock.calls.filter(
      ([, delay]) =>
        delay === EXAMPLE_STORE_RECHECK_MS || delay === EXAMPLE_STORE_POLL_MS,
    );
  await vi.waitFor(() => expect(scheduled().length).toBe(count));
  // Drain one macrotask. The verdict's render can commit after it on a loaded
  // machine (#1511), so a check of what the verdict renders waits for it, or
  // renders the tree again first when the verdict renders nothing.
  await act(async () => {});
  const [callback, delayMs] = scheduled()[count - 1] ?? [];
  if (typeof callback !== "function") throw new Error("no check scheduled");
  return { next: () => callback(), delayMs };
}

/**
 * Render the rail, and hand back a way to render the same tree again: React
 * renders any update still waiting for its Scheduler task with it, so what
 * follows reads the hook's verdict even when that verdict changes nothing.
 */
function renderRail() {
  const tree = (
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <Sidebar
            environment="offline"
            credentialState="none"
            healthContextKey="offline:none"
            activityItems={[]}
            activityUnseen={0}
            requestsUnseen={0}
          />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>
  );
  const { rerender } = render(tree);
  return {
    rail: within(screen.getByRole("complementary")),
    renderAgain: () => rerender(tree),
  };
}

const STATUS = /^Not running\. Stop PayPal Emulator, then run npm run demo\.$/;

describe("the example store status", () => {
  it("says the store is not running, as the link's description", async () => {
    const { rail } = renderRail();

    const status = await rail.findByText(
      (_text, node) =>
        node?.tagName === "P" && STATUS.test(node.textContent ?? ""),
    );
    const link = rail.getByRole("link", {
      name: /^Open example store/,
    });
    expect(link.getAttribute("aria-describedby")).toBe(status.id);
    expect(within(status).getByText("npm run demo").tagName).toBe("CODE");
  });

  it("drops the line at the next check once the store answers, and then checks less often", async () => {
    const { rail } = renderRail();
    const first = await checksRead(1);
    // The hook sets its verdict after awaiting the answer, outside act, so
    // React commits it from a Scheduler task, which on a loaded machine runs
    // after the one macrotask `checksRead` drains (#1511): wait for the line.
    await waitFor(() => expect(rail.queryByText(/Not running/)).not.toBeNull());
    // While the store is down the next check comes soon, so a store that was
    // still compiling when the dashboard loaded is not reported for long.
    expect(first.delayMs).toBe(EXAMPLE_STORE_RECHECK_MS);

    store = { body: { reachable: true }, status: 200 };
    await act(async () => first.next());
    const second = await checksRead(2);

    await waitFor(() => expect(rail.queryByText(/Not running/)).toBeNull());
    expect(
      rail
        .getByRole("link", { name: /^Open example store/ })
        .hasAttribute("aria-describedby"),
    ).toBe(false);
    expect(second.delayMs).toBe(EXAMPLE_STORE_POLL_MS);
  });

  it.each([
    ["an error status", { body: { reachable: false }, status: 500 }],
    ["a body of the wrong shape", { body: { reachable: "no" }, status: 200 }],
    ["an empty body", { body: null, status: 200 }],
  ])(
    "claims nothing when PayPal Emulator answers with %s",
    async (_case, answer) => {
      store = answer;
      const { rail, renderAgain } = renderRail();

      // Asserted only once the hook has read this answer and its verdict has
      // rendered. The right verdict renders nothing, so there is no line to
      // wait for, and `checksRead`'s drain can end before a wrong one commits
      // (#1511): render the tree again so React renders the verdict first.
      const read = await checksRead(1);
      renderAgain();
      expect(rail.queryByText(/Not running/)).toBeNull();
      expect(read.delayMs).toBe(EXAMPLE_STORE_RECHECK_MS);
    },
  );
});
