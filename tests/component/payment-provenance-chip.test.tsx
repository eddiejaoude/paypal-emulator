/**
 * `components/dashboard/payment-provenance` — the mark on a payment PayPal Emulator
 * observed before PayPal's reporting API published it, and its use in the
 * payments table (#331).
 *
 * The store half is already pinned in tests/unit/payment-provenance.test.ts:
 * which writer stores which `source`, and which sources the Overview counts.
 * What can only break in a rendered tree is the other half of that promise:
 *
 *   • A LEDGER row must render no chip at all. `reporting` and `emulator`
 *     rows ARE the money the Overview counts, so a mark reading "not counted
 *     in the Overview figures" on one of them is a false statement about the
 *     figures — and the chip's disappearance is the signal that the reporting
 *     row has landed, which a chip on every row destroys.
 *   • An OBSERVED row must render the word. Colour carries nothing on its
 *     own, and the two observed sources are told apart by their label only.
 *   • The explanation must be reachable with the keyboard alone. This is the
 *     one a regression breaks silently: drop `tabIndex` (or move the sentence
 *     into a hover-only tooltip) and the chip still looks right in every
 *     screenshot while the reason it exists becomes unreadable to anyone not
 *     using a mouse. Inside the table it is worse than invisible: roving-rows
 *     gives each `<tr>` its own `aria-label`, which REPLACES the row's
 *     contents when the row is focused, so a chip that is not focusable in
 *     its own right is never announced at all.
 *
 * The components are real. `next/navigation` and the sync Server Action are
 * mocked because the filter panel above the table owns them and neither runs
 * here; the chip and the table are what is under test.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserEvent } from "@testing-library/user-event";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";
import { PaymentsClient } from "@/components/dashboard/payments-client";
import { ToastProvider } from "@/components/ui/toast";
import type { PaymentSource, PaymentWithTimeline } from "@/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard/payments",
}));
vi.mock("@/app/actions/sync", () => ({ updateTransactionFilters: vi.fn() }));
vi.mock("@/app/actions/reset", () => ({ removeObservedPayment: vi.fn() }));

/** The consequence both observed sources state, and no ledger row may. */
const NOT_COUNTED = /not counted in the Overview figures/;

/**
 * What each source puts on screen. Written out rather than derived from
 * PAYMENT_PROVENANCE, which would only assert the table against itself: the
 * WORD is the contract, and `proxied` / `fetched` / `confirmed` are what the payments page,
 * the detail page and the docs all say.
 */
const CASES: Array<{ source: PaymentSource; chip: string | null }> = [
  { source: "reporting", chip: null },
  { source: "emulator", chip: null },
  { source: "proxy", chip: "proxied" },
  { source: "orders_api", chip: "fetched" },
  { source: "webhook", chip: "confirmed" },
];

/**
 * Tab forward until the chip carrying `label` holds focus, or give up.
 *
 * `document.body` is rejected explicitly: with nothing focusable on the page
 * Tab leaves focus on the body, whose text contains every chip's — so a
 * predicate that only looked for the word would report a chip nobody can
 * reach as reachable. The chip's own text STARTS with the label (the
 * explanation follows it, visually hidden), which no ancestor's does.
 */
async function tabToChip(
  user: UserEvent,
  label: string,
  limit = 40,
): Promise<Element | null> {
  for (let i = 0; i < limit; i += 1) {
    await user.tab();
    const active = document.activeElement;
    if (!active || active === document.body) continue;
    if ((active.textContent ?? "").trim().startsWith(label)) return active;
  }
  return null;
}

describe("PaymentProvenanceChip, per source", () => {
  it.each(CASES)("$source renders $chip", ({ source, chip }) => {
    const { container } = render(<PaymentProvenanceChip source={source} />);

    if (chip === null) {
      // Nothing at all, not an empty wrapper: a ledger row must look exactly
      // as it did before provenance existed.
      expect(container.childElementCount).toBe(0);
      return;
    }
    expect(screen.getByText(chip)).toBeTruthy();
    expect(screen.getAllByText(NOT_COUNTED).length).toBeGreaterThan(0);
  });
});

describe("PaymentProvenanceChip, without a mouse", () => {
  it("takes focus and carries its explanation inside the focused element", async () => {
    const user = userEvent.setup();
    render(<PaymentProvenanceChip source="proxy" />);

    const focused = await tabToChip(user, "proxied");
    expect(focused).not.toBeNull();

    // The sentence is INSIDE the thing focus landed on. A described-by
    // target elsewhere in the row, or a hover-only tooltip, both leave this
    // false while looking identical.
    expect(focused?.textContent).toMatch(NOT_COUNTED);
  });

  it("says the reason once: the visible copy is hidden from assistive tech", async () => {
    const user = userEvent.setup();
    render(<PaymentProvenanceChip source="orders_api" />);

    const copies = screen.getAllByText(NOT_COUNTED);
    // Two nodes hold the sentence — the visually hidden one that is read and
    // the styled tooltip that is seen — and exactly one of them is exposed,
    // or the explanation is announced twice in a row.
    expect(copies).toHaveLength(2);
    const exposed = copies.filter(
      (node) => node.closest('[aria-hidden="true"]') === null,
    );
    expect(exposed).toHaveLength(1);

    const focused = await tabToChip(user, "fetched");
    expect(focused).not.toBeNull();
    expect(focused?.contains(exposed[0] ?? null)).toBe(true);
  });
});

/** A reporting row: PayPal's own ledger, so it wears no mark. */
const REPORTED: PaymentWithTimeline = {
  kind: "transaction",
  source: "reporting",
  id: "FAKE-TXN-0001-T0006-0",
  transactionId: "FAKE-TXN-0001",
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 41,
  currency: "USD",
  customer: "fake-buyer@sandbox.example.com",
  customerName: "Fake Buyer",
  createdAt: "2026-03-17T09:00:00.000Z",
  timeline: [],
};

/** The same money, hours earlier, seen passing through the proxy. */
const OBSERVED: PaymentWithTimeline = {
  kind: "order",
  source: "proxy",
  id: "ORD-FAKE-9",
  status: "COMPLETED",
  amount: 42,
  currency: "USD",
  customer: "fake-buyer@sandbox.example.com",
  createdAt: "2026-03-17T12:00:00.000Z",
  intent: "CAPTURE",
  timeline: [],
};

function renderTable(payments: PaymentWithTimeline[]) {
  // The provider the dashboard layout mounts: an observed row now carries a
  // Remove, and that control reports through the toast.
  return render(
    <ToastProvider>
      <PaymentsClient
        payments={payments}
        total={payments.length}
        page={1}
        pageSize={25}
        lastPage={1}
        rangeReversed={false}
        filters={{}}
        offline={false}
        synced={false}
        showActions={false}
        emptyHint={null}
        syncFilters={{ status: "", type: "", currency: "" }}
        currencies={["USD"]}
        facets={{ statuses: [], kinds: [] }}
      />
    </ToastProvider>,
  );
}

describe("The payments table, marking observed rows", () => {
  it("marks the observed row and leaves the reported one bare", () => {
    renderTable([OBSERVED, REPORTED]);

    // One chip for two rows. A table that passed a constant source, or
    // dropped `source` on the way through, fails here in both directions.
    expect(screen.getAllByText(/^(proxied|fetched)$/)).toHaveLength(1);
    expect(screen.getByText("proxied")).toBeTruthy();
  });

  it("keeps the chip reachable by keyboard from inside a row", async () => {
    const user = userEvent.setup();
    renderTable([OBSERVED, REPORTED]);

    const focused = await tabToChip(user, "proxied");
    expect(focused).not.toBeNull();
    expect(focused?.textContent).toMatch(NOT_COUNTED);
  });
});

/**
 * The table's Actions column is gated on `showActions`, which is
 * `offline || synced`: false on a sandbox app whose transactions sync has
 * never succeeded, which is a fresh app or one PayPal refuses for want of
 * Transaction Search. The gate is right for a money button and wrong for an
 * observation, which the recording proxy wrote from PayPal's own answer and
 * which nothing else can ever remove (#339). `renderTable` above passes
 * `showActions={false}`, so these two cases are exactly that environment.
 */
describe("The payments table on a sandbox app that has never synced", () => {
  it("offers Remove on an observed row", () => {
    renderTable([OBSERVED]);

    expect(screen.getByRole("columnheader", { name: "Actions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("keeps the column out when every row is PayPal's own", () => {
    // No observation, so nothing on the page is PayPal Emulator's to remove, and the
    // money buttons are still refused: the column has nothing to hold.
    renderTable([REPORTED]);

    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("asks the question on Enter, instead of expanding the row", async () => {
    // The row itself opens on Enter (roving-rows), and that handler used to
    // run for keys pressed on the row's own children too: it preventDefault
    // ed the Enter the button was about to act on and toggled the timeline
    // instead, so Remove was reachable by keyboard and not operable by one.
    const user = userEvent.setup();
    renderTable([OBSERVED]);

    screen.getByRole("button", { name: "Remove" }).focus();
    await user.keyboard("{Enter}");

    expect(
      screen.getByText(/PayPal has not reported this payment/),
    ).toBeTruthy();
    // The expanded panel an empty timeline renders, which a toggled row
    // would have shown.
    expect(screen.queryByText("No timeline events available.")).toBeNull();
    // And the answer is where focus already is, rather than several tabs
    // away with nothing announced.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep" }),
    );
  });

  it("still expands the row on Enter pressed on the row itself", async () => {
    // The other half of the same guard: narrowing it to the row's own keys
    // must not cost the row its own behaviour.
    const user = userEvent.setup();
    renderTable([OBSERVED]);

    screen.getByRole("row", { name: /Payment ORD-FAKE-9/ }).focus();
    await user.keyboard("{Enter}");

    expect(screen.getByText("No timeline events available.")).toBeTruthy();
  });

  it("hands focus back to Remove when the question is declined", async () => {
    // Keep unmounts itself, so without this the developer who changed their
    // mind is left on <body>, one row further from where they started than
    // when they pressed Remove.
    const user = userEvent.setup();
    renderTable([OBSERVED]);

    screen.getByRole("button", { name: "Remove" }).focus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Keep" }));

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Remove" }),
    );
  });
});
