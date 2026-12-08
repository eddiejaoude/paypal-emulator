/**
 * `components/approval/approve-buttons`: where the buyer is sent, and what
 * the end state says about it (#1191).
 *
 * - A custom-scheme return_url / cancel_url (`myapp://…`) is followed. The
 *   page does not unload for one, so the card settles into its end state,
 *   takes focus (#865) and names the URL it sent the buyer to.
 * - A refused URL (`javascript:` and the rest, or not absolute) is never
 *   passed to `window.location.assign`, whether the server reports it as
 *   refused or it reaches the component as a target. The end state names
 *   the value and the reason, as text and never as a link.
 * - With no URL, the hint names the field for the kind and the query real
 *   PayPal appends for it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApproveButtons } from "@/components/approval/approve-buttons";
import {
  classifyReturnUrl,
  ignoredReturnUrl,
  type IgnoredReturnUrl,
} from "@/lib/approval-redirect";

const { approveOrderAction } = vi.hoisted(() => ({
  approveOrderAction: vi.fn(),
}));
vi.mock("@/app/actions/approval", () => ({ approveOrderAction }));

const assign = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, assign },
  });
});

type Kind = "order" | "subscription" | "plan-change";

const SUBSCRIPTION = "I-EXAMPLE00001";
const SUBSCRIPTION_QUERY =
  "subscription_id=I-EXAMPLE00001&ba_token=BA-EXAMPLE00001&token=EC-EXAMPLE00001";

function renderButtons(
  props: {
    token?: string;
    kind?: Kind;
    cancelUrl?: string;
    ignoredCancelUrl?: IgnoredReturnUrl;
  } = {},
) {
  render(
    <ApproveButtons
      token={props.token ?? SUBSCRIPTION}
      kind={props.kind ?? "subscription"}
      cardTitleAs="h1"
      hasReturnUrl={false}
      cancelUrl={props.cancelUrl}
      ignoredCancelUrl={props.ignoredCancelUrl}
    />,
  );
}

async function press(name: string) {
  await userEvent.click(screen.getByRole("button", { name }));
}

/** The refused values the issue names, as the server would record them. */
const REFUSED = [
  "javascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  'vbscript:msgbox("x")',
  "file:///etc/passwd",
  "blob:http://localhost:3000/0b7e1c2a-5f2d-4c51-9a0e-1f6b1c2d3e4f",
  "about:blank",
  "filesystem:http://localhost:3000/temporary/x",
  "/relative/path",
  "not a url at all",
];

/** How the server records `value` as refused (lib/emulator/approval-context.ts). */
function refusal(value: string): IgnoredReturnUrl {
  const verdict = classifyReturnUrl(value);
  if (!verdict || "ok" in verdict) throw new Error(`${value} is not refused`);
  return ignoredReturnUrl(verdict);
}

/** The reason sentence the end state gives for `refused`. */
function reasonText(refused: IgnoredReturnUrl): string {
  return refused.reason === "scheme"
    ? `PayPal Emulator does not redirect to ${refused.scheme} URLs.`
    : "it is not an absolute URL.";
}

describe("a custom-scheme redirect is followed and settles the card", () => {
  it("happy path: approving with a myapp:// return_url assigns it, settles approved, focuses the heading and names the URL", async () => {
    const returnUrl = `myapp://checkout/done?${SUBSCRIPTION_QUERY}`;
    approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl });
    renderButtons();
    await press("Approve subscription");

    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(returnUrl));
    const status = await screen.findByRole("status");
    const heading = within(status).getByRole("heading", {
      name: "Subscription approved",
    });
    // The approved card is set after the action's await, so it commits from a
    // Scheduler task, and the effect that focuses its heading runs in a later
    // one: findByRole can resolve between the two on a loaded machine
    // (#1511).
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(status.textContent).toContain(
      `PayPal Emulator sent the buyer to ${returnUrl}. If no app opened, nothing on this device is registered for myapp:.`,
    );
    expect(within(status).queryByRole("link")).toBeNull();
  });

  it("happy path: cancelling to a myapp:// cancel_url assigns it with the subscription query and names it", async () => {
    renderButtons({ cancelUrl: "myapp://checkout/cancel" });
    await press("Cancel and return");

    const target = `myapp://checkout/cancel?${SUBSCRIPTION_QUERY}`;
    expect(assign).toHaveBeenCalledWith(target);
    const status = await screen.findByRole("status");
    const heading = within(status).getByRole("heading", {
      name: "Subscription not approved",
    });
    expect(document.activeElement).toBe(heading);
    expect(status.textContent).toContain(
      `PayPal Emulator sent the buyer to ${target}.`,
    );
    expect(approveOrderAction).not.toHaveBeenCalled();
  });

  it("boundary: a web cancel_url still leaves the page with no end state, an order with ?token= only", async () => {
    renderButtons({
      token: "ORD-7K2P",
      kind: "order",
      cancelUrl: "https://app.example.com/cart",
    });
    await press("Cancel and return");

    expect(assign).toHaveBeenCalledWith(
      "https://app.example.com/cart?token=ORD-7K2P",
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("boundary: a plan change cancels with the subscription query, not the order's", async () => {
    renderButtons({
      kind: "plan-change",
      cancelUrl: "https://app.example.com/plans?from=change",
    });
    await press("Cancel and return");

    expect(assign).toHaveBeenCalledWith(
      `https://app.example.com/plans?from=change&${SUBSCRIPTION_QUERY}`,
    );
  });
});

describe("a refused URL is never followed, and the end state says why", () => {
  it.each(REFUSED)(
    "boundary: return_url %j reported by the server is named with its reason and never assigned",
    async (value) => {
      const refused = refusal(value);
      approveOrderAction.mockResolvedValueOnce({
        success: true,
        ignoredReturnUrl: refused,
      });
      renderButtons();
      await press("Approve subscription");

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain(
        `Your return_url ${refused.value} was ignored: ${reasonText(refused)}`,
      );
      expect(status.textContent).not.toContain("Pass ");
      expect(within(status).queryByRole("link")).toBeNull();
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it.each(REFUSED)(
    "boundary: cancel_url %j reported by the server is named with its reason and never assigned",
    async (value) => {
      const refused = refusal(value);
      renderButtons({
        kind: "order",
        token: "ORD-7K2P",
        ignoredCancelUrl: refused,
      });
      await press("Cancel and return");

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain(
        `Your cancel_url ${refused.value} was ignored: ${reasonText(refused)}`,
      );
      expect(within(status).queryByRole("link")).toBeNull();
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "vbscript:x",
    "file:///etc/passwd",
    "about:blank",
  ])(
    "boundary: a refused target %j that reaches the component is not assigned either",
    async (base) => {
      // Defense in depth: the server never returns one of these, and the
      // component that navigates refuses it all the same.
      const returnUrl = `${base}?token=ORD-7K2P&PayerID=MOCKPAYER123`;
      approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl });
      renderButtons({ kind: "order", token: "ORD-7K2P" });
      await press("Approve payment");

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain(
        `Your return_url ${returnUrl} was ignored`,
      );
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it("boundary: a refused value longer than 200 characters is shown cut, with an ellipsis", async () => {
    const long = `javascript:${"a".repeat(300)}`;
    approveOrderAction.mockResolvedValueOnce({
      success: true,
      ignoredReturnUrl: refusal(long),
    });
    renderButtons();
    await press("Approve subscription");

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain(`${long.slice(0, 200)}… was ignored`);
    expect(status.textContent).not.toContain(long);
  });
});

describe("with no URL sent, the hint names the field and query for the kind", () => {
  it.each([
    {
      kind: "order" as const,
      token: "ORD-7K2P",
      approve: "Approve payment",
      text: "With real PayPal the buyer would be redirected to your return_url with ?token=&PayerID=. Pass payment_source.paypal.experience_context.return_url (or the deprecated application_context.return_url) on create to test that redirect here too.",
    },
    {
      kind: "subscription" as const,
      token: SUBSCRIPTION,
      approve: "Approve subscription",
      text: "With real PayPal the buyer would be redirected to your return_url with ?subscription_id=&ba_token=&token=. Pass application_context.return_url on create to test that redirect here too.",
    },
    {
      kind: "plan-change" as const,
      token: SUBSCRIPTION,
      approve: "Approve plan change",
      text: "With real PayPal the buyer would be redirected to your return_url with ?subscription_id=&ba_token=&token=. Pass application_context.return_url on revise to test that redirect here too.",
    },
  ])(
    "happy path ($kind): approving names its return_url field and query",
    async ({ kind, token, approve, text }) => {
      approveOrderAction.mockResolvedValueOnce({ success: true });
      renderButtons({ kind, token });
      await press(approve);

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain(text);
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      kind: "order" as const,
      token: "ORD-7K2P",
      text: "With real PayPal the buyer would land on your cancel_url (your onCancel path) with ?token=. Pass payment_source.paypal.experience_context.cancel_url (or the deprecated application_context.cancel_url) on create to test that redirect here too.",
    },
    {
      kind: "subscription" as const,
      token: SUBSCRIPTION,
      text: "With real PayPal the buyer would land on your cancel_url (your onCancel path) with ?subscription_id=&ba_token=&token=. Pass application_context.cancel_url on create to test that redirect here too.",
    },
    {
      kind: "plan-change" as const,
      token: SUBSCRIPTION,
      text: "Pass application_context.cancel_url on revise to test that redirect here too.",
    },
  ])(
    "boundary ($kind): cancelling names its cancel_url field and query",
    async ({ kind, token, text }) => {
      renderButtons({ kind, token });
      await press("Cancel and return");

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain(text);
    },
  );
});
