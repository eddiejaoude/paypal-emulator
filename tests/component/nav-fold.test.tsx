/**
 * The rail's foldable sections (#1021), in components/layout/sidebar.tsx.
 *
 * Folding is only safe if it never hides something the developer needs:
 * the page they are on, a count of new API requests, or a failing health
 * check. Those are the contracts here, plus the two ways the open state
 * outlives a render: the cookie the browser writes, and the server-read
 * value the layout hands back. The whole rail is rendered, because the
 * failure being defended against is the heading and the rows disagreeing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";
import { Sidebar } from "@/components/layout/sidebar";
import { NAV_GROUPS_COOKIE } from "@/components/layout/nav-items";
import { ToastProvider } from "@/components/ui/toast";
import type { CollapsibleNavGroup } from "@/components/layout/nav-items";
import {
  HEALTH_UNAVAILABLE_SENTENCE,
  type HealthSummary,
} from "@/lib/health-summary";

let currentPath = "/dashboard";

vi.mock("next/navigation", () => ({
  usePathname: () => currentPath,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/app/actions/sync", () => ({
  switchToSandbox: vi.fn(),
  loadMockData: vi.fn(),
  syncAll: vi.fn(),
}));

const fetchMock = vi.fn();
let health: HealthSummary = {
  pass: 8,
  warn: 0,
  fail: 0,
  overallStatus: "pass",
};
let healthHttpStatus = 200;

beforeEach(() => {
  currentPath = "/dashboard";
  health = { pass: 8, warn: 0, fail: 0, overallStatus: "pass" };
  healthHttpStatus = 200;
  document.cookie = `${NAV_GROUPS_COOKIE}=; path=/; max-age=0`;
  fetchMock.mockReset();
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const isHealth = String(input) === "/api/paypal-emulator/health";
    const body = isHealth
      ? health
      : { items: [], unseen: 0, unseenRequests: 0 };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: isHealth ? healthHttpStatus : 200,
        headers: { "content-type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function Rail({
  requestsUnseen = 0,
  open = [],
}: {
  requestsUnseen?: number;
  open?: CollapsibleNavGroup[];
}) {
  return (
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <Sidebar
            environment="offline"
            credentialState="none"
            healthContextKey="offline:none"
            activityItems={[]}
            activityUnseen={2}
            requestsUnseen={requestsUnseen}
            initialOpenNavGroups={open}
          />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>
  );
}

/** The desktop rail. The drawer copy is not mounted until it is opened. */
function aside() {
  return within(screen.getByRole("complementary"));
}

function heading(name: "Resources" | "Observe") {
  return aside().getByRole("button", { name: new RegExp(`^${name}`) });
}

describe("the rail's first view", () => {
  it("shows the starting path and folds the specialist sections", () => {
    render(<Rail />);

    // Always shown: the three top-level rows, Activity with its count.
    expect(aside().getByRole("link", { name: "Overview" })).toBeTruthy();
    expect(aside().getByRole("link", { name: "Journeys" })).toBeTruthy();
    expect(
      aside().getByRole("link", { name: /^Activity\s*2\s*unseen$/ }),
    ).toBeTruthy();
    expect(aside().getByRole("link", { name: "Test Lab" })).toBeTruthy();

    expect(heading("Resources").getAttribute("aria-expanded")).toBe("false");
    expect(heading("Observe").getAttribute("aria-expanded")).toBe("false");
    expect(aside().queryByRole("link", { name: "Payments" })).toBeNull();
    expect(aside().queryByRole("link", { name: "Sync History" })).toBeNull();
  });

  it("opens the sections the server read from the cookie", () => {
    render(<Rail open={["Observe"]} />);

    expect(heading("Observe").getAttribute("aria-expanded")).toBe("true");
    expect(aside().getByRole("link", { name: "Sync History" })).toBeTruthy();
    expect(heading("Resources").getAttribute("aria-expanded")).toBe("false");
  });
});

describe("folding by hand", () => {
  it("opens and folds a section, and remembers it in the cookie", () => {
    render(<Rail />);

    fireEvent.click(heading("Resources"));
    expect(heading("Resources").getAttribute("aria-expanded")).toBe("true");
    expect(aside().getByRole("link", { name: "Payments" })).toBeTruthy();
    expect(document.cookie).toContain(`${NAV_GROUPS_COOKIE}=resources`);

    fireEvent.click(heading("Resources"));
    expect(aside().queryByRole("link", { name: "Payments" })).toBeNull();
    expect(document.cookie).not.toContain("resources");
  });

  it("points each heading at the list it opens", () => {
    render(<Rail />);

    const list = document.getElementById(
      heading("Observe").getAttribute("aria-controls")!,
    );
    expect(list?.getAttribute("aria-label")).toBe("Observe");
  });
});

describe("arriving on a page inside a folded section", () => {
  it("opens that section on the first render, so the active row is on screen", () => {
    currentPath = "/dashboard/payments/PAY-1";
    render(<Rail />);

    expect(heading("Resources").getAttribute("aria-expanded")).toBe("true");
    expect(
      aside()
        .getByRole("link", { name: "Payments" })
        .getAttribute("data-nav-active"),
    ).toBe("true");
  });

  it("opens it on a client navigation too, without keeping it as a choice", () => {
    const { rerender } = render(<Rail />);
    expect(heading("Observe").getAttribute("aria-expanded")).toBe("false");

    currentPath = "/dashboard/logs";
    rerender(<Rail />);

    expect(heading("Observe").getAttribute("aria-expanded")).toBe("true");
    // Visiting is not choosing: a reload on Overview still starts folded.
    expect(document.cookie).not.toContain("observe");
  });

  it("lets the developer fold the current page's section, and drops the marker", () => {
    currentPath = "/dashboard/payments";
    render(<Rail />);
    expect(document.querySelector("aside .nav-marker")).not.toBeNull();

    // Arrival opens a section; it does not hold it open against the hand,
    // and the marker does not point at a row that is no longer there.
    fireEvent.click(heading("Resources"));
    expect(heading("Resources").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("aside .nav-marker")).toBeNull();
  });
});

describe("what a folded Observe heading repeats", () => {
  it("names the API Requests count it is hiding, in words a sighted reader sees too", () => {
    render(<Rail requestsUnseen={6} />);

    expect(
      aside().getByRole("button", {
        name: /^Observe\s*\.\s*API Requests\s*6\s*new$/,
      }),
    ).toBeTruthy();
    // "6 new", not a bare "6": the word is painted, not screen-reader only.
    const word = within(heading("Observe")).getByText("new", { exact: false });
    expect(word.className).not.toContain("sr-only");
  });

  it("repeats a failing Health verdict, in full words", async () => {
    health = { pass: 3, warn: 2, fail: 1, overallStatus: "fail" };
    render(<Rail />);

    await waitFor(() =>
      expect(
        aside().getByRole("button", {
          name: /^Observe\s*\.\s*Health status: 3 passing, 2 warnings, 1 failing$/,
        }),
      ).toBeTruthy(),
    );
    expect(heading("Observe").textContent).toContain("1 fail");
  });

  it("does not repeat a passing verdict, which asks nothing of the developer", async () => {
    render(<Rail />);

    // The folded Health row holds the passing verdict once it lands, so
    // this is not passing on "Checking".
    await waitFor(() =>
      expect(
        aside().getByRole("link", {
          name: /^Health\s*\.\s*Health status: 8 passing/,
          hidden: true,
        }),
      ).toBeTruthy(),
    );
    expect(aside().getByRole("button", { name: "Observe" })).toBeTruthy();
  });

  it("repeats Unknown when the checks could not run, since that asks for action", async () => {
    healthHttpStatus = 500;
    render(<Rail />);

    await waitFor(() =>
      expect(
        aside().getByRole("button", {
          name: new RegExp(
            `^Observe\\s*\\.\\s*${HEALTH_UNAVAILABLE_SENTENCE}$`,
          ),
        }),
      ).toBeTruthy(),
    );
    expect(heading("Observe").textContent).toContain("Unknown");
  });

  it("hands the chips back to the rows once it is open", () => {
    render(<Rail requestsUnseen={6} />);
    fireEvent.click(heading("Observe"));

    expect(aside().getByRole("button", { name: "Observe" })).toBeTruthy();
    expect(
      aside().getByRole("link", { name: /^API Requests\s*6\s*new$/ }),
    ).toBeTruthy();
  });
});
