/**
 * `components/dashboard/payments-filter` — the search/date inputs against the
 * URL that owns them (#187).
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
 * the other half of the panel and never runs here.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PaymentsFilter } from "@/components/dashboard/payments-filter";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/app/actions/sync", () => ({
  updateTransactionFilters: vi.fn(),
}));

const SYNC = { status: "", type: "", currency: "" };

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

describe("PaymentsFilter", () => {
  it("shows the filters the URL arrived with", () => {
    render(
      <PaymentsFilter
        initialQ="alice@example.com"
        initialFrom="2026-01-01"
        initialTo="2026-01-31"
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    expect(values()).toEqual({
      q: "alice@example.com",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    // The Clear affordance only exists while something is filtered.
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();
  });

  it("follows new props — a cleared URL empties the inputs without a remount", () => {
    const { rerender } = render(
      <PaymentsFilter
        initialQ="alice@example.com"
        initialFrom="2026-01-01"
        initialTo="2026-01-31"
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    rerender(
      <PaymentsFilter
        initialQ=""
        initialFrom=""
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    expect(values()).toEqual({ q: "", from: "", to: "" });
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("follows new props when the URL changes to a different filter", () => {
    const { rerender } = render(
      <PaymentsFilter
        initialQ=""
        initialFrom=""
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    // A deep link into the table, e.g. from the command palette.
    rerender(
      <PaymentsFilter
        initialQ="8XY123"
        initialFrom="2026-02-01"
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    expect(values()).toEqual({ q: "8XY123", from: "2026-02-01", to: "" });
  });

  it("keeps what the user is typing when a re-render brings the same URL", () => {
    const { rerender } = render(
      <PaymentsFilter
        initialQ=""
        initialFrom=""
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    fireEvent.change(fields().q, { target: { value: "half-typed" } });

    // A sync finishing re-renders the page with new currencies but the SAME
    // query string: an unsubmitted search must not be wiped from under the
    // user, which is what re-seeding on every render would do.
    rerender(
      <PaymentsFilter
        initialQ=""
        initialFrom=""
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD", "EUR"]}
      />,
    );

    expect(values().q).toBe("half-typed");
  });

  it("pushes the typed filters onto the URL on submit", () => {
    router.push.mockClear();
    render(
      <PaymentsFilter
        initialQ=""
        initialFrom=""
        initialTo=""
        syncFilters={SYNC}
        currencies={["USD"]}
      />,
    );

    fireEvent.change(fields().q, { target: { value: " 8XY123 " } });
    fireEvent.change(fields().to, { target: { value: "2026-03-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(router.push).toHaveBeenCalledWith(
      "/dashboard/payments?q=8XY123&to=2026-03-01",
    );
  });
});
