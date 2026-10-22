/**
 * The sidebar's example store status (#1030), in components/layout/sidebar.tsx.
 *
 * "Open example store" is offered on every install, and it opened a dead tab
 * whenever the store had not been started. So while the store does not
 * answer, the rail says so beside the link and names the command that starts
 * it; once it answers, the line goes away without a reload; and when Studio
 * cannot say either way, the rail claims nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { Sidebar } from "@/components/layout/sidebar";
import { EXAMPLE_STORE_POLL_MS } from "@/components/layout/example-store-status";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
}));
vi.mock("@/app/actions/sync", () => ({
  switchToSandbox: vi.fn(),
  loadMockData: vi.fn(),
  syncAll: vi.fn(),
}));

/** What GET /api/health/example-store answers next: a body, or a status. */
let store: { body: unknown; status: number };

beforeEach(() => {
  store = { body: { reachable: false }, status: 200 };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const path = String(input);
      const [body, status] =
        path === "/api/health/example-store"
          ? [store.body, store.status]
          : path === "/api/studio/health"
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderRail() {
  render(
    <ToastProvider>
      <NavDrawerProvider>
        <Sidebar
          environment="offline"
          credentialState="none"
          healthContextKey="offline:none"
          activityItems={[]}
          activityUnseen={0}
          requestsUnseen={0}
        />
      </NavDrawerProvider>
    </ToastProvider>,
  );
  return within(screen.getByRole("complementary"));
}

const STATUS =
  /^Not running\. Stop Studio, then run npm run demo to start both\.$/;

describe("the example store status", () => {
  it("says the store is not running, as the link's description", async () => {
    const rail = renderRail();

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

  it("drops the line at the next check once the store answers", async () => {
    // Only the poll's interval is faked; the fetches still resolve.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const rail = renderRail();
    await rail.findByText(/Not running/);

    store = { body: { reachable: true }, status: 200 };
    await act(() => vi.advanceTimersByTimeAsync(EXAMPLE_STORE_POLL_MS));

    expect(rail.queryByText(/Not running/)).toBeNull();
    expect(
      rail
        .getByRole("link", { name: /^Open example store/ })
        .hasAttribute("aria-describedby"),
    ).toBe(false);
  });

  it.each([
    ["an error status", { body: { reachable: false }, status: 500 }],
    ["a body of the wrong shape", { body: { reachable: "no" }, status: 200 }],
    ["an empty body", { body: null, status: 200 }],
  ])("claims nothing when Studio answers with %s", async (_case, answer) => {
    store = answer;
    const rail = renderRail();

    // The health badge settles after the store check was sent, so by then
    // the store's answer has been read too.
    await rail.findByText("1 pass");
    expect(rail.queryByText(/Not running/)).toBeNull();
  });
});
