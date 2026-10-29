import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  NavDrawerProvider,
  NavDrawerTrigger,
} from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";
import { Sidebar } from "@/components/layout/sidebar";
import { chipStyles, type ChipHue } from "@/components/ui/badge";
import { ToastProvider } from "@/components/ui/toast";
import type { HealthSummary } from "@/lib/health-summary";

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

function healthResponse(summary: HealthSummary): Response {
  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function activityResponse(): Response {
  return new Response(
    JSON.stringify({ items: [], unseen: 0, unseenRequests: 0 }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * Keep the Health, Activity and example store requests independent when one
 * render fires all three: only Health draws from `responses`.
 */
function mockHealthResponses(
  ...responses: (Response | Promise<Response>)[]
): void {
  let nextHealthResponse = 0;
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    if (String(input) === "/api/paypal-emulator/activity") {
      return Promise.resolve(activityResponse());
    }
    if (String(input) === "/api/health/example-store") {
      return Promise.resolve(Response.json({ reachable: true }));
    }

    const response =
      responses[nextHealthResponse] ?? responses[responses.length - 1];
    if (response === undefined) {
      throw new Error("A Health response was not configured for this test.");
    }
    nextHealthResponse += 1;
    return Promise.resolve(response);
  });
}

function healthRequestCount(): number {
  return fetchMock.mock.calls.filter(
    ([input]) => String(input) === "/api/paypal-emulator/health",
  ).length;
}

/**
 * Observe open, so the Health row itself is on screen. What a folded Observe
 * heading repeats is tests/component/nav-fold.test.tsx's subject.
 */
function RailFixture({ contextKey }: { contextKey: string }) {
  return (
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <NavDrawerTrigger />
          <Sidebar
            environment="offline"
            credentialState="none"
            healthContextKey={contextKey}
            activityItems={[]}
            initialOpenNavGroups={["Observe"]}
          />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>
  );
}

function rail(contextKey = "offline:none") {
  return render(<RailFixture contextKey={contextKey} />);
}

const PRESENTATIONS: {
  name: string;
  summary: HealthSummary;
  label: string;
  hue: ChipHue;
  accessibleSummary: string;
}[] = [
  {
    name: "failing",
    summary: { pass: 7, warn: 0, fail: 1, overallStatus: "fail" },
    label: "1 fail",
    hue: "failed",
    accessibleSummary: "7 passing, 0 warnings, 1 failing",
  },
  {
    name: "warning",
    summary: { pass: 7, warn: 1, fail: 0, overallStatus: "warn" },
    label: "1 warn",
    hue: "waiting",
    accessibleSummary: "7 passing, 1 warning, 0 failing",
  },
  {
    name: "passing",
    summary: { pass: 8, warn: 0, fail: 0, overallStatus: "pass" },
    label: "8 pass",
    hue: "settled",
    accessibleSummary: "8 passing, 0 warnings, 0 failing",
  },
];

describe("Health navigation status", () => {
  it.each(PRESENTATIONS)(
    "renders the $name verdict with its count, hue and complete summary",
    async ({ summary, label, hue, accessibleSummary }) => {
      mockHealthResponses(healthResponse(summary));
      rail();

      const link = await screen.findByRole("link", {
        name: new RegExp(`^Health.*Health status: ${accessibleSummary}$`),
      });
      const badge = within(link).getByText(label);
      for (const className of chipStyles[hue].split(" ")) {
        expect(badge.parentElement?.classList.contains(className)).toBe(true);
      }
      expect(healthRequestCount()).toBe(1);
    },
  );

  it("shows a neutral loading state without implying that checks pass", () => {
    const { promise } = Promise.withResolvers<Response>();
    mockHealthResponses(promise);
    rail();

    const link = screen.getByRole("link", {
      name: /^Health.*Health status: checking$/,
    });
    expect(within(link).getByText("Checking")).toBeTruthy();
  });

  it("shows Unknown when the health request fails", async () => {
    mockHealthResponses(new Response("{}", { status: 503 }));
    rail();

    const link = await screen.findByRole("link", {
      name: /Health status unavailable.*Open Health and reload the page/,
    });
    expect(within(link).getByText("Unknown")).toBeTruthy();
  });

  it("rejects a response whose counts contradict its verdict", async () => {
    mockHealthResponses(
      healthResponse({ pass: 7, warn: 0, fail: 1, overallStatus: "pass" }),
    );
    rail();

    await screen.findByRole("link", {
      name: /Health status unavailable.*Open Health and reload the page/,
    });
  });

  it("rechecks after a server-pushed data change without polling", async () => {
    mockHealthResponses(
      healthResponse({ pass: 8, warn: 0, fail: 0, overallStatus: "pass" }),
      healthResponse({ pass: 7, warn: 0, fail: 1, overallStatus: "fail" }),
    );
    rail();
    await screen.findByRole("link", { name: /8 passing.*0 failing/ });

    fireEvent(window, new Event("paypal:synced"));

    await screen.findByRole("link", { name: /7 passing.*1 failing/ });
    expect(healthRequestCount()).toBe(2);
  });

  it("spends one recheck on a burst of server-pushed changes", async () => {
    mockHealthResponses(
      healthResponse({ pass: 8, warn: 0, fail: 0, overallStatus: "pass" }),
      healthResponse({ pass: 7, warn: 0, fail: 1, overallStatus: "fail" }),
    );
    rail();
    await screen.findByRole("link", { name: /8 passing.*0 failing/ });

    // A webhook burst is the case the debounce exists for: one delivery per
    // event would be one emulator or PayPal probe per delivery.
    for (let i = 0; i < 3; i += 1) {
      fireEvent(window, new Event("paypal:synced"));
    }

    await screen.findByRole("link", { name: /7 passing.*1 failing/ });
    expect(healthRequestCount()).toBe(2);
  });

  it("discards the prior verdict when the target context changes", async () => {
    const second = Promise.withResolvers<Response>();
    mockHealthResponses(
      healthResponse({ pass: 8, warn: 0, fail: 0, overallStatus: "pass" }),
      second.promise,
    );
    const view = rail("offline:none");
    const link = await screen.findByRole("link", {
      name: /8 passing.*0 warnings/,
    });

    view.rerender(<RailFixture contextKey="sandbox:profile-a:test-1" />);

    // The previous target's verdict must be gone BEFORE the new one lands,
    // not merely replaced once it does: `8 pass` beside a sandbox the rail has
    // not checked yet is the wrong answer, not a stale one.
    await waitFor(() =>
      expect(within(link).getByText("Checking")).toBeTruthy(),
    );
    expect(link.textContent).not.toContain("8 passing");

    second.resolve(
      healthResponse({ pass: 7, warn: 1, fail: 0, overallStatus: "warn" }),
    );

    await screen.findByRole("link", { name: /7 passing.*1 warning/ });
    expect(healthRequestCount()).toBe(2);
  });

  it("shares one health result with the desktop rail and mobile drawer", async () => {
    mockHealthResponses(
      healthResponse({ pass: 7, warn: 1, fail: 0, overallStatus: "warn" }),
    );
    rail();
    await screen.findByRole("link", { name: /7 passing.*1 warning/ });

    fireEvent.click(
      screen.getByRole("button", { name: "Open navigation menu" }),
    );

    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(
      within(drawer).getByRole("link", { name: /7 passing.*1 warning/ }),
    ).toBeTruthy();
    await waitFor(() => expect(healthRequestCount()).toBe(1));
  });
});
