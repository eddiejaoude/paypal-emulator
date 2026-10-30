/**
 * The Subscriptions and Disputes action cells inside the rows that wrap them
 * (#1218, the #346 rule).
 *
 * Both tables render their rows as `ClickableTr`, which opens the row on a
 * press: the subscription's page, or the disputed payment. RovingRow leaves a
 * press that lands ON a control alone (components/ui/roving-rows.tsx), but a
 * confirm question, a result line or the gap beside an input is not a
 * control, so each page wraps its action cell in `RowActionCell`
 * (app/dashboard/subscriptions/page.tsx, app/dashboard/disputes/page.tsx).
 * These render the row the page renders, open a confirmation, and click the
 * question itself: the row must stay where it is, mid-confirmation.
 *
 * The Server Actions are mocked: what is under test is where a press goes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SubscriberActions } from "@/components/dashboard/subscriber-actions";
import { DisputeActions } from "@/components/dashboard/dispute-actions";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { RowActionCell } from "@/components/ui/row-action-cell";
import { ToastProvider } from "@/components/ui/toast";

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => routerPush(href),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => "/dashboard",
}));

vi.mock("@/app/actions/subscription", () => ({
  approveSubscriber: vi.fn(),
  reviseSubscriber: vi.fn(),
  suspendSubscriber: vi.fn(),
  cancelSubscriber: vi.fn(),
  reactivateSubscriber: vi.fn(),
  fireRenewal: vi.fn(),
  advanceSubscriptionTo: vi.fn(),
  failNextPayment: vi.fn(),
  endTrialNow: vi.fn(),
  startBillingNow: vi.fn(),
  expireSubscription: vi.fn(),
  refundLastPayment: vi.fn(),
  reverseLastPaymentByPayPal: vi.fn(),
}));

vi.mock("@/app/actions/dispute", () => ({
  acceptClaim: vi.fn(),
  acceptDisputeOffer: vi.fn(),
  adjudicateDispute: vi.fn(),
  escalateDispute: vi.fn(),
  makeDisputeOffer: vi.fn(),
  provideDisputeEvidence: vi.fn(),
  sendDisputeMessage: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * A row as the page renders it: an identity cell and the actions, wrapped in
 * RowActionCell unless `wrapped` is false (the boundary that shows the
 * wrapper is what keeps the row put).
 */
function renderRow(
  href: string,
  label: string,
  actions: React.ReactNode,
  wrapped = true,
) {
  return render(
    <ToastProvider>
      <main id="main" tabIndex={0}>
        <table>
          <tbody>
            <RovingRowsProvider count={1}>
              <ClickableTr href={href} label={label}>
                <td>identity</td>
                <td>
                  {wrapped ? (
                    <RowActionCell className="contents">
                      {actions}
                    </RowActionCell>
                  ) : (
                    actions
                  )}
                </td>
              </ClickableTr>
            </RovingRowsProvider>
          </tbody>
        </table>
      </main>
    </ToastProvider>,
  );
}

describe("a Subscriptions row mid-confirmation", () => {
  const HREF = "/dashboard/subscriptions/I-ROWPRESS";
  const actions = (
    <SubscriberActions
      subscriptionId="I-ROWPRESS"
      status="ACTIVE"
      planId="P-BASIC"
      plans={[]}
      offline
    />
  );

  it("stays put when the cancel question itself is clicked", async () => {
    const user = userEvent.setup();
    renderRow(HREF, "Open subscription I-ROWPRESS", actions);

    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );
    await user.click(
      screen.getByText("Cancel this subscription? It cannot be undone."),
    );

    expect(routerPush).not.toHaveBeenCalled();
    // Still asking: the confirmation was not torn down by a navigation.
    expect(
      screen.queryByText("Cancel this subscription? It cannot be undone."),
    ).not.toBeNull();
  });

  it("boundary: a click on the row's own text still opens it", async () => {
    const user = userEvent.setup();
    renderRow(HREF, "Open subscription I-ROWPRESS", actions);

    await user.click(screen.getByText("identity"));

    expect(routerPush).toHaveBeenCalledWith(HREF);
  });

  it("boundary: without RowActionCell the same click opens the row", async () => {
    // Why the page wraps the cell: RovingRow only leaves CONTROLS alone, and
    // the question is text.
    const user = userEvent.setup();
    renderRow(HREF, "Open subscription I-ROWPRESS", actions, false);

    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );
    expect(routerPush).not.toHaveBeenCalled();
    await user.click(
      screen.getByText("Cancel this subscription? It cannot be undone."),
    );

    expect(routerPush).toHaveBeenCalledWith(HREF);
  });
});

describe("a Disputes row mid-confirmation", () => {
  const HREF = "/dashboard/payments/ORD-ROWPRESS";
  const actions = (
    <DisputeActions
      disputeId="PP-D-ROWPRESS"
      resolved={false}
      stage="INQUIRY"
      awaitingSeller
      offerPending={false}
      amount={50}
    />
  );

  it("stays put when the accept-claim question itself is clicked", async () => {
    const user = userEvent.setup();
    renderRow(HREF, "Open the payment disputed in PP-D-ROWPRESS", actions);

    await user.click(screen.getByRole("button", { name: "Accept claim" }));
    // By its words: the toast region is an alert too.
    const question = screen.getByText(
      "Accept the claim? This refunds the buyer.",
    );
    expect(question.getAttribute("role")).toBe("alert");
    await user.click(question);

    expect(routerPush).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Accept the claim? This refunds the buyer."),
    ).not.toBeNull();
  });
});
