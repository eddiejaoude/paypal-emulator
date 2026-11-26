/**
 * `components/dashboard/payments-filter` — the search/date inputs against the
 * URL that owns them (#187), the status / type / currency chips that narrow
 * the table in place, and the PayPal sync scope folded away beneath them
 * (#1193).
 *
 * `?q=&from=&to=` are the source of truth for these three fields, but they
 * were only ever read to SEED `useState`, so anything that changed the URL
 * without remounting the component — Clear, the browser Back button, a deep
 * link followed from the command palette, a revalidation after a data reset —
 * left the inputs showing the previous query while the table below showed the
 * new one. The fix reconciles the props during render, which only a re-render
 * with new props can demonstrate: hence `rerender`, in the component project.
 *
 * The two seams are mocked and nothing else: `useRouter`, because applying a
 * filter IS `router.push`, and the sync-filter Server Action, which belongs to
 * the other half of the panel.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { PaymentsFilter } from "@/components/dashboard/payments-filter";
import type { PaymentFacets, PaymentFilters } from "@/lib/sync-store";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const updateTransactionFilters = vi.hoisted(() => vi.fn());
vi.mock("@/app/actions/sync", () => ({ updateTransactionFilters }));

const SYNC: TransactionSearchFilters = { status: "", type: "", currency: "" };

const FACETS: PaymentFacets = {
  statuses: ["COMPLETED", "PENDING", "REFUNDED"],
  kinds: ["order", "transaction"],
};

beforeEach(() => {
  router.push.mockClear();
  updateTransactionFilters.mockReset();
});

function renderFilter({
  filters = {},
  facets = FACETS,
  syncFilters = SYNC,
  currencies = ["EUR", "USD"],
  offline = true,
}: {
  filters?: PaymentFilters;
  facets?: PaymentFacets;
  syncFilters?: TransactionSearchFilters;
  currencies?: string[];
  offline?: boolean;
} = {}) {
  const element = (
    props: Partial<{
      filters: PaymentFilters;
      syncFilters: TransactionSearchFilters;
      currencies: string[];
    }> = {},
  ) => (
    <PaymentsFilter
      filters={props.filters ?? filters}
      facets={facets}
      syncFilters={props.syncFilters ?? syncFilters}
      currencies={props.currencies ?? currencies}
      offline={offline}
    />
  );
  const view = render(element());
  return {
    ...view,
    rerenderWith: (props: Parameters<typeof element>[0]) =>
      view.rerender(element(props)),
  };
}

/** The three URL-backed inputs, as a reader of the DOM sees them. */
function fields() {
  return {
    q: screen.getByLabelText("Search") as HTMLInputElement,
    from: screen.getByLabelText("From") as HTMLInputElement,
    to: screen.getByLabelText("To") as HTMLInputElement,
  };
}

function values() {
  const { q, from, to } = fields();
  return { q: q.value, from: from.value, to: to.value };
}

/** One chip group, found the way assistive tech finds it: by its label. */
function group(name: "Status" | "Type" | "Currency") {
  return screen.getByRole("list", { name });
}

function chip(groupName: "Status" | "Type" | "Currency", name: string) {
  return within(group(groupName)).getByRole("link", { name });
}

/** The href's query as a plain object, so key order does not matter. */
function query(link: HTMLElement) {
  const href = link.getAttribute("href") ?? "";
  const url = new URL(href, "http://studio.test");
  expect(url.pathname).toBe("/dashboard/payments");
  return Object.fromEntries(url.searchParams);
}

describe("PaymentsFilter: the URL-backed search and dates", () => {
  it("shows the filters the URL arrived with", () => {
    renderFilter({
      filters: { q: "alice@example.com", from: "2026-01-01", to: "2026-01-31" },
    });

    expect(values()).toEqual({
      q: "alice@example.com",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    // The Clear affordance only exists while something is filtered.
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();
  });

  it("follows new props — a cleared URL empties the inputs without a remount", () => {
    const { rerenderWith } = renderFilter({
      filters: { q: "alice@example.com", from: "2026-01-01", to: "2026-01-31" },
    });

    rerenderWith({ filters: {} });

    expect(values()).toEqual({ q: "", from: "", to: "" });
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("follows new props when the URL changes to a different filter", () => {
    const { rerenderWith } = renderFilter();

    // A deep link into the table, e.g. from the command palette.
    rerenderWith({ filters: { q: "8XY123", from: "2026-02-01" } });

    expect(values()).toEqual({ q: "8XY123", from: "2026-02-01", to: "" });
  });

  it("keeps what the user is typing when a re-render brings the same URL", () => {
    const { rerenderWith } = renderFilter({ currencies: ["USD"] });

    fireEvent.change(fields().q, { target: { value: "half-typed" } });

    // A sync finishing re-renders the page with new currencies but the SAME
    // query string: an unsubmitted search must not be wiped from under the
    // user, which is what re-seeding on every render would do.
    rerenderWith({ currencies: ["USD", "EUR"] });

    expect(values().q).toBe("half-typed");
  });

  it("pushes the typed filters onto the URL on submit", () => {
    renderFilter();

    fireEvent.change(fields().q, { target: { value: " 8XY123 " } });
    fireEvent.change(fields().to, { target: { value: "2026-03-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(router.push).toHaveBeenCalledWith(
      "/dashboard/payments?q=8XY123&to=2026-03-01",
    );
  });

  it("keeps the chips in force when the search form is submitted", () => {
    renderFilter({
      filters: { status: "COMPLETED", kind: "order", currency: "USD" },
    });

    fireEvent.change(fields().q, { target: { value: "chen" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(router.push).toHaveBeenCalledTimes(1);
    const pushed = new URL(
      String(router.push.mock.calls[0]?.[0]),
      "http://studio.test",
    );
    expect(Object.fromEntries(pushed.searchParams)).toEqual({
      q: "chen",
      status: "COMPLETED",
      type: "order",
      currency: "USD",
    });
  });

  it.each([
    ["a status chip", { status: "PENDING" }],
    ["a type chip", { kind: "transaction" }],
    ["a currency chip", { currency: "EUR" }],
  ] satisfies [string, PaymentFilters][])(
    "offers Clear for %s alone, and Clear drops every filter",
    (_, filters) => {
      renderFilter({ filters });

      fireEvent.click(screen.getByRole("button", { name: "Clear" }));

      expect(router.push).toHaveBeenCalledWith("/dashboard/payments");
    },
  );
});

describe("PaymentsFilter: the status, type and currency chips", () => {
  it("lists Any, then each stored value, in the order the facets give", () => {
    renderFilter();

    expect(
      within(group("Status"))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Any", "COMPLETED", "PENDING", "REFUNDED"]);
    expect(
      within(group("Type"))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Any", "Order", "Transaction"]);
    expect(
      within(group("Currency"))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Any", "EUR", "USD"]);
  });

  it("marks exactly one chip per group as current: Any when unfiltered", () => {
    renderFilter({ filters: { kind: "order" } });

    for (const [name, current] of [
      ["Status", "Any"],
      ["Type", "Order"],
      ["Currency", "Any"],
    ] as const) {
      const marked = within(group(name))
        .getAllByRole("link")
        .filter((link) => link.getAttribute("aria-current") === "page");
      expect(marked.map((link) => link.textContent)).toEqual([current]);
    }
  });

  it("changes only its own parameter, keeps every other one, and drops the page", () => {
    // The page is never a filter prop: the page passes the six filters and
    // nothing else, so no chip can carry `page=` back to page 3 of a
    // different result set.
    renderFilter({
      filters: {
        q: "chen",
        from: "2026-01-01",
        to: "2026-12-31",
        status: "COMPLETED",
        kind: "order",
        currency: "USD",
      },
    });

    expect(query(chip("Status", "PENDING"))).toEqual({
      q: "chen",
      from: "2026-01-01",
      to: "2026-12-31",
      status: "PENDING",
      type: "order",
      currency: "USD",
    });
    expect(query(chip("Type", "Transaction"))).toEqual({
      q: "chen",
      from: "2026-01-01",
      to: "2026-12-31",
      status: "COMPLETED",
      type: "transaction",
      currency: "USD",
    });
    expect(query(chip("Currency", "EUR"))).toEqual({
      q: "chen",
      from: "2026-01-01",
      to: "2026-12-31",
      status: "COMPLETED",
      type: "order",
      currency: "EUR",
    });
  });

  it("removes its own parameter on Any, and only that one", () => {
    renderFilter({
      filters: { status: "COMPLETED", kind: "order", currency: "USD" },
    });

    expect(query(chip("Status", "Any"))).toEqual({
      type: "order",
      currency: "USD",
    });
    expect(query(chip("Type", "Any"))).toEqual({
      status: "COMPLETED",
      currency: "USD",
    });
    expect(query(chip("Currency", "Any"))).toEqual({
      status: "COMPLETED",
      type: "order",
    });
  });

  it("points Any at the bare page when it is the only filter in force", () => {
    renderFilter({ filters: { status: "COMPLETED" } });

    expect(chip("Status", "Any").getAttribute("href")).toBe(
      "/dashboard/payments",
    );
  });

  it.each([
    ["no values", { statuses: [], kinds: [] }, [] as string[]],
    ["one value", { statuses: ["COMPLETED"], kinds: ["order"] }, ["USD"]],
  ] satisfies [string, PaymentFacets, string[]][])(
    "hides a group with %s: nothing to choose between",
    (_, facets, currencies) => {
      renderFilter({ facets, currencies });

      expect(screen.queryByRole("list", { name: "Status" })).toBeNull();
      expect(screen.queryByRole("list", { name: "Type" })).toBeNull();
      expect(screen.queryByRole("list", { name: "Currency" })).toBeNull();
    },
  );

  it("shows a single-value group while its filter is in force, so it can be cleared", () => {
    renderFilter({
      facets: { statuses: ["COMPLETED"], kinds: ["order"] },
      currencies: ["USD"],
      filters: { status: "COMPLETED" },
    });

    expect(
      within(group("Status"))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Any", "COMPLETED"]);
    expect(chip("Status", "COMPLETED").getAttribute("aria-current")).toBe(
      "page",
    );
    // The other single-value groups stay hidden: nothing is set on them.
    expect(screen.queryByRole("list", { name: "Type" })).toBeNull();
  });

  it("offers a deep-linked value no stored row holds, as the current chip", () => {
    // A valid status the store has none of (a refund that has not happened
    // yet): the group must say which chip is on, or the empty table below
    // looks like a fault.
    renderFilter({ filters: { status: "DECLINED", currency: "GBP" } });

    expect(chip("Status", "DECLINED").getAttribute("aria-current")).toBe(
      "page",
    );
    expect(chip("Currency", "GBP").getAttribute("aria-current")).toBe("page");
  });
});

describe("PaymentsFilter: the PayPal sync scope", () => {
  it("is absent offline, where there is no sync to scope", () => {
    renderFilter({ offline: true });

    expect(screen.queryByTestId("sync-filters")).toBeNull();
    expect(screen.queryByText(/PayPal sync scope/)).toBeNull();
  });

  it("is collapsed on load, under a summary of the stored filters", () => {
    renderFilter({ offline: false });

    const summary = screen.getByText(
      "PayPal sync scope: no PayPal-side filters",
    );
    expect(summary.tagName).toBe("SUMMARY");
    const details = summary.closest("details");
    expect(details?.open).toBe(false);
    // Still in the DOM, unchanged, for when the summary is opened.
    const panel = screen.getByTestId("sync-filters");
    expect(details?.contains(panel)).toBe(true);
    expect(
      within(panel).getByRole("button", { name: "Save sync filters" }),
    ).toBeTruthy();
  });

  it("names the stored filters in the summary, not the unsaved selects", () => {
    renderFilter({
      offline: false,
      syncFilters: { status: "S", type: "", currency: "USD" },
    });

    const panel = screen.getByTestId("sync-filters");
    fireEvent.change(within(panel).getByLabelText("Transaction status"), {
      target: { value: "D" },
    });

    expect(
      screen.getByText("PayPal sync scope: status S · currency USD"),
    ).toBeTruthy();
  });

  it("saves the selects for the next sync, as settings rather than URL state", async () => {
    updateTransactionFilters.mockResolvedValue({
      success: true,
      filters: { status: "S", type: "T0006", currency: "" },
    });
    const { rerenderWith } = renderFilter({ offline: false });
    const panel = screen.getByTestId("sync-filters");

    // They start unset, and the line under them says exactly that: a
    // control that claimed to be filtering when it was not would be worse
    // than none.
    expect(within(panel).getByText("no PayPal-side filters")).toBeTruthy();

    fireEvent.change(within(panel).getByLabelText("Transaction status"), {
      target: { value: "S" },
    });
    fireEvent.change(within(panel).getByLabelText("Transaction type"), {
      target: { value: "T0006" },
    });
    fireEvent.click(
      within(panel).getByRole("button", { name: "Save sync filters" }),
    );

    expect(updateTransactionFilters).toHaveBeenCalledWith({
      status: "S",
      type: "T0006",
      currency: "",
    });
    expect(
      await within(panel).findByText("status S · type T0006"),
    ).toBeTruthy();
    // Persisted as settings, never in the URL.
    expect(router.push).not.toHaveBeenCalled();

    // The reload: the page renders again with what the store now holds, and
    // the summary and the selects both read it.
    rerenderWith({ syncFilters: { status: "S", type: "T0006", currency: "" } });
    expect(
      screen.getByText("PayPal sync scope: status S · type T0006"),
    ).toBeTruthy();
    expect(
      (within(panel).getByLabelText("Transaction status") as HTMLSelectElement)
        .value,
    ).toBe("S");
  });

  it("resets to no filters, and a reload shows them unset again", async () => {
    updateTransactionFilters.mockResolvedValue({
      success: true,
      filters: { status: "", type: "", currency: "" },
    });
    const { rerenderWith } = renderFilter({
      offline: false,
      syncFilters: { status: "S", type: "T0006", currency: "USD" },
    });
    const panel = screen.getByTestId("sync-filters");

    for (const label of [
      "Transaction status",
      "Transaction type",
      "Currency",
    ]) {
      fireEvent.change(within(panel).getByLabelText(label), {
        target: { value: "" },
      });
    }
    fireEvent.click(
      within(panel).getByRole("button", { name: "Save sync filters" }),
    );

    expect(updateTransactionFilters).toHaveBeenCalledWith({
      status: "",
      type: "",
      currency: "",
    });
    expect(
      await within(panel).findByText("no PayPal-side filters"),
    ).toBeTruthy();

    rerenderWith({ syncFilters: SYNC });
    expect(
      screen.getByText("PayPal sync scope: no PayPal-side filters"),
    ).toBeTruthy();
  });

  it("says so inline when the save is refused, and keeps the selects", async () => {
    updateTransactionFilters.mockResolvedValue({
      success: false,
      error: "Transaction type must be a T-code.",
    });
    renderFilter({ offline: false });
    const panel = screen.getByTestId("sync-filters");

    fireEvent.change(within(panel).getByLabelText("Transaction status"), {
      target: { value: "S" },
    });
    fireEvent.click(
      within(panel).getByRole("button", { name: "Save sync filters" }),
    );

    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Transaction type must be a T-code.",
    );
    expect(
      (within(panel).getByLabelText("Transaction status") as HTMLSelectElement)
        .value,
    ).toBe("S");
    // The summary still names what is stored, which the refusal left alone.
    expect(
      screen.getByText("PayPal sync scope: no PayPal-side filters"),
    ).toBeTruthy();
  });
});
