/**
 * The Test Lab's buyer step, per target (#1022): on the emulator the Orders
 * and Subscriptions panels approve in place through PayPal Emulator's overlay and offer
 * the magic amounts; on PayPal's sandbox they keep PayPal's approve URL in a
 * new tab and name the sandbox buyer.
 *
 * The Server Actions are mocked: what is under test is which control each
 * result produces and where it points, not the call itself. The overlay
 * opening and approving is e2e/sandbox.spec.ts's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SandboxResult } from "@/app/actions/sandbox";
import { OrdersSection } from "@/components/dashboard/test-lab/orders-panel";
import { SubscriptionsSection } from "@/components/dashboard/test-lab/subscriptions-panel";
import {
  FAILURE_SCENARIO_COUNT,
  SCENARIO_BY_CENTS,
  SCENARIO_LABEL,
} from "@/lib/emulator/scenario-cents";
import type { TestLabTarget } from "@/lib/test-lab";
import type { BillingPlan } from "@/types";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));

const actions = vi.hoisted(() => ({
  sandboxCreateOrder: vi.fn<() => Promise<SandboxResult>>(),
  sandboxCaptureOrder: vi.fn<() => Promise<SandboxResult>>(),
  sandboxCreateSubscription: vi.fn<() => Promise<SandboxResult>>(),
}));
vi.mock("@/app/actions/sandbox", () => ({
  ...actions,
  sandboxAuthorizeOrder: vi.fn(),
  sandboxCaptureAuthorization: vi.fn(),
  sandboxVoidAuthorization: vi.fn(),
}));

const SANDBOX_APPROVE = "https://www.sandbox.paypal.com/checkoutnow?token=5O1";

function created(id: string, approveUrl: string): SandboxResult {
  return {
    success: true,
    endpoint: "/v2/checkout/orders",
    method: "POST",
    statusCode: 201,
    meta: { orderId: id, approveUrl },
  };
}

function refused(issues: readonly string[]): SandboxResult {
  return {
    success: false,
    endpoint: "/v2/checkout/orders/{id}/capture",
    method: "POST",
    statusCode: 422,
    error: "PayPal POST /v2/checkout/orders/ORD-1/capture failed (422)",
    issues,
  };
}

function renderOrders(target: TestLabTarget) {
  return render(<OrdersSection orders={[]} report={vi.fn()} target={target} />);
}

async function createOrder(id: string, approveUrl: string) {
  actions.sandboxCreateOrder.mockResolvedValueOnce(created(id, approveUrl));
  await userEvent.click(
    screen.getByRole("button", { name: "POST /v2/checkout/orders" }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Orders panel on the emulator", () => {
  it("approves a created order in place, through the overlay route", async () => {
    renderOrders("emulator");
    await createOrder("ORD-NEW1", "http://localhost:2999/api/mock/approve");

    expect(
      await screen.findByText(
        "Order created. Approve it as the buyer, then continue below.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/sandbox buyer/)).toBeNull();
    // A soft navigation to PayPal Emulator's own path, not the emulator's absolute
    // link, which would be a hard navigation past the overlay.
    expect(screen.queryByRole("link", { name: "approve it" })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Approve as the buyer" }),
    );
    expect(push).toHaveBeenCalledWith("/approve?token=ORD-NEW1");
  });

  it("puts the approve control on an ORDER_NOT_APPROVED refusal, for the order that was refused", async () => {
    renderOrders("emulator");
    await createOrder("ORD-NEW2", "http://localhost:2999/api/mock/approve");
    // The created order's id fills Order ID in a commit made after the
    // action's await, outside the press's act. A capture pressed before that
    // commit submits the field empty, the required field stops the submit,
    // and nothing is captured (#1511).
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("Order ID").value).toBe(
        "ORD-NEW2",
      ),
    );
    actions.sandboxCaptureOrder.mockResolvedValueOnce(
      refused(["ORDER_NOT_APPROVED", "UNPROCESSABLE_ENTITY"]),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /orders\/\{id\}\/capture/ }),
    );
    expect(
      await screen.findByText(
        "The order must be in APPROVED status. Approve it as the buyer first.",
      ),
    ).toBeTruthy();

    // Editing the field afterwards does not retarget the refusal's control.
    const orderId = screen.getByLabelText("Order ID");
    await userEvent.clear(orderId);
    await userEvent.type(orderId, "ORD-OTHER");
    const approve = screen.getAllByRole("button", {
      name: "Approve as the buyer",
    });
    expect(approve).toHaveLength(2);
    const last = approve.at(-1);
    if (!last) throw new Error("no approve control on the refusal");
    await userEvent.click(last);
    expect(push).toHaveBeenLastCalledWith("/approve?token=ORD-NEW2");
  });

  it.each([
    [
      "INSTRUMENT_DECLINED, a 422 on an approved order",
      ["INSTRUMENT_DECLINED"],
    ],
    ["no PayPal body at all", []],
  ])(
    "says the call failed, with no approve control, for %s",
    async (_, issues) => {
      renderOrders("emulator");
      await userEvent.type(screen.getByLabelText("Order ID"), "ORD-DECLINED");
      actions.sandboxCaptureOrder.mockResolvedValueOnce(refused(issues));
      await userEvent.click(
        screen.getByRole("button", { name: /orders\/\{id\}\/capture/ }),
      );
      expect(
        await screen.findByText(
          "The call failed. See the response for details.",
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/APPROVED status/)).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Approve as the buyer" }),
      ).toBeNull();
    },
  );

  it("offers one chip per magic amount plus success, each filling a valid amount", async () => {
    renderOrders("emulator");
    const group = screen.getByRole("group", { name: "Emulator scenarios" });
    const chips = [...group.querySelectorAll("button")];
    expect(chips).toHaveLength(FAILURE_SCENARIO_COUNT + 1);
    expect(chips[0]?.textContent).toBe("10.00 Success");

    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    for (const [cents, scenario] of Object.entries(SCENARIO_BY_CENTS)) {
      const value = `10.${cents.padStart(2, "0")}`;
      await userEvent.click(
        screen.getByRole("button", {
          name: `${value} ${SCENARIO_LABEL[scenario]}`,
        }),
      );
      expect(amount.value).toBe(value);
      expect(amount.checkValidity()).toBe(true);
    }
  });
});

describe("Orders panel on PayPal's sandbox", () => {
  it("keeps PayPal's approve URL in a new tab and names the sandbox buyer", async () => {
    renderOrders("sandbox");
    expect(
      screen.queryByRole("group", { name: "Emulator scenarios" }),
    ).toBeNull();
    await createOrder("5O1", SANDBOX_APPROVE);

    const link = await screen.findByRole("link", { name: "approve it" });
    expect(link.getAttribute("href")).toBe(SANDBOX_APPROVE);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.parentElement?.textContent).toBe(
      "Order created. Have your sandbox buyer approve it then continue below.",
    );
    expect(
      screen.queryByRole("button", { name: "Approve as the buyer" }),
    ).toBeNull();
  });

  it("names the sandbox buyer on ORDER_NOT_APPROVED, with no emulator control", async () => {
    renderOrders("sandbox");
    await userEvent.type(screen.getByLabelText("Order ID"), "5O1");
    actions.sandboxCaptureOrder.mockResolvedValueOnce(
      refused(["ORDER_NOT_APPROVED"]),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /orders\/\{id\}\/capture/ }),
    );
    expect(
      await screen.findByText(
        "The order must be in APPROVED status. Make sure your sandbox buyer has approved the order first.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Approve as the buyer" }),
    ).toBeNull();
  });

  it("shows no approve step when PayPal returned no safe approve URL", async () => {
    renderOrders("sandbox");
    await createOrder("5O2", "javascript:alert(1)");
    await screen.findByRole("button", { name: "POST /v2/checkout/orders" });
    expect(screen.queryByText(/Order created/)).toBeNull();
  });
});

describe("Subscriptions panel", () => {
  const plans = [{ id: "P-1", name: "Pro" }] as BillingPlan[];

  async function subscribe(target: TestLabTarget, approveUrl: string) {
    render(
      <SubscriptionsSection plans={plans} report={vi.fn()} target={target} />,
    );
    actions.sandboxCreateSubscription.mockResolvedValueOnce({
      success: true,
      endpoint: "/v1/billing/subscriptions",
      method: "POST",
      statusCode: 201,
      meta: { subscriptionId: "I-NEW1", approveUrl },
    });
    await userEvent.click(
      screen.getByRole("button", { name: "POST /v1/billing/subscriptions" }),
    );
  }

  it("approves an I- subscription in place on the emulator", async () => {
    await subscribe("emulator", "http://localhost:2999/api/mock/approve");
    expect(
      await screen.findByText(
        "Subscription created. Approve it as the buyer to activate it.",
      ),
    ).toBeTruthy();
    await userEvent.click(
      screen.getByRole("button", { name: "Approve as the buyer" }),
    );
    expect(push).toHaveBeenCalledWith("/approve?token=I-NEW1");
  });

  it("keeps PayPal's approve URL in a new tab on the sandbox", async () => {
    const approve =
      "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=I-NEW1";
    await subscribe("sandbox", approve);
    const link = await screen.findByRole("link", { name: "approve it" });
    expect(link.getAttribute("href")).toBe(approve);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.parentElement?.textContent).toBe(
      "Subscription created. Have your sandbox buyer approve it to activate.",
    );
  });
});
