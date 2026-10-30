/**
 * An Orders v2 create that names `payment_source.paypal` without a
 * `vault_id` (#838): PayPal's current wallet flow, in place of the
 * deprecated top-level `application_context`.
 *
 * What sandbox answered, measured 2026-10-08 by the three
 * `payment_source.paypal` steps in tests/contract/support/scenarios.ts:
 *
 *   • the create is `200` (not `201`), `PAYER_ACTION_REQUIRED`, links
 *     `self` and `payer-action` and nothing else, and no `create_time`;
 *   • the read is `PAYER_ACTION_REQUIRED` with a `create_time` and neither
 *     `payer` nor `update_time`;
 *   • a capture before the buyer acts is `422 ORDER_NOT_APPROVED`.
 *
 * Offline the buyer's leg is PayPal Emulator's approval page, so the rest is pinned
 * here: the page sends the buyer back to `experience_context.return_url`,
 * and the capture then succeeds. The boundaries are the orders this must
 * NOT change: no `payment_source` stays CREATED with `approve`, and the
 * deprecated `application_context` still redirects. A saved wallet
 * (`vault_id`) charging in the create call is pinned in
 * tests/unit/emulator-vault.test.ts, which needs the vault this file does
 * not set up.
 *
 * Real SQLite in a temp dir, driven through handleEmulatorRequest and the
 * approval page's own Server Action.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as ApprovalActions from "@/app/actions/approval";
import type * as ApprovalContextModule from "@/lib/emulator/approval-context";
import type { EmulatorResponse } from "@/lib/emulator/wire";

// The action refuses a non-local caller (assertLocalRequest, #525), which
// reads a Host from the request context: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("paypal-source", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let approval: typeof ApprovalActions;
let approvalContext: typeof ApprovalContextModule;
let token: string;

// Imported after tempDataDir points the data directory at the temp dir, as
// every emulator test file here does (tests/support/temp-data-dir.ts).
beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  approval = await import("@/app/actions/approval");
  approvalContext = await import("@/lib/emulator/approval-context");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** One `links[]` entry's `rel` and `href`, through guards. */
function linkOf(entry: unknown): { rel: unknown; href: unknown } {
  if (typeof entry !== "object" || entry === null) {
    return { rel: undefined, href: undefined };
  }
  return {
    rel: "rel" in entry ? entry.rel : undefined,
    href: "href" in entry ? entry.href : undefined,
  };
}

function links(res: EmulatorResponse): Array<{ rel: unknown; href: unknown }> {
  const raw = body(res).links;
  return (Array.isArray(raw) ? raw : []).map(linkOf);
}

function rels(res: EmulatorResponse): string[] {
  return links(res)
    .map((link) => String(link.rel))
    .sort();
}

function href(res: EmulatorResponse, rel: string): unknown {
  return links(res).find((link) => link.rel === rel)?.href;
}

/** The first `details[]` entry of a refusal: its issue and description. */
function detail(res: EmulatorResponse): {
  issue: unknown;
  description: string;
} {
  const details = body(res).details;
  const first: unknown = Array.isArray(details) ? details[0] : undefined;
  if (typeof first !== "object" || first === null) {
    return { issue: undefined, description: "" };
  }
  return {
    issue: "issue" in first ? first.issue : undefined,
    description:
      "description" in first && typeof first.description === "string"
        ? first.description
        : "",
  };
}

const RETURN_URL = "https://shop.example.com/checkout/complete";
const CANCEL_URL = "https://shop.example.com/checkout/cancel";

function createOrder(
  extra: Record<string, unknown>,
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
): Promise<EmulatorResponse> {
  return call("POST", ["v2", "checkout", "orders"], {
    intent,
    purchase_units: [{ amount: { currency_code: "USD", value: "20.00" } }],
    ...extra,
  });
}

function walletOrder(
  experienceContext: Record<string, unknown>,
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
): Promise<EmulatorResponse> {
  return createOrder(
    { payment_source: { paypal: { experience_context: experienceContext } } },
    intent,
  );
}

describe("a create that names payment_source.paypal", () => {
  it("answers 200 PAYER_ACTION_REQUIRED with exactly self and payer-action", async () => {
    const created = await walletOrder({
      return_url: RETURN_URL,
      cancel_url: CANCEL_URL,
    });

    expect(created.status).toBe(200);
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(rels(created)).toEqual(["payer-action", "self"]);
    expect(href(created, "payer-action")).toContain(
      `/approve?token=${String(body(created).id)}`,
    );
    // Sandbox's create carries no create_time for this order; its read does.
    expect(body(created)).not.toHaveProperty("create_time");
    expect(body(created).payment_source).toEqual({ paypal: {} });
  });

  it("approves on the PayPal Emulator page, redirects to experience_context.return_url, then captures", async () => {
    const created = await walletOrder({
      return_url: RETURN_URL,
      cancel_url: CANCEL_URL,
    });
    const id = String(body(created).id);
    expect(approvalContext.getApprovalContext(id).cancelUrl).toBe(CANCEL_URL);

    const approved = await approval.approveOrderAction(id);
    expect(approved).toEqual({
      success: true,
      message: expect.stringContaining(`order ${id} is APPROVED`),
      returnUrl: `${RETURN_URL}?token=${id}&PayerID=MOCKPAYER123`,
    });

    const read = await call("GET", ["v2", "checkout", "orders", id]);
    expect(body(read).status).toBe("APPROVED");

    const captured = await call("POST", [
      "v2",
      "checkout",
      "orders",
      id,
      "capture",
    ]);
    expect(captured.status).toBe(201);
    expect(body(captured).status).toBe("COMPLETED");
  });

  it("reads PAYER_ACTION_REQUIRED while pending, with no payer and no update_time", async () => {
    const created = await walletOrder({ return_url: RETURN_URL });
    const id = String(body(created).id);

    const read = await call("GET", ["v2", "checkout", "orders", id]);
    expect(read.status).toBe(200);
    expect(body(read).status).toBe("PAYER_ACTION_REQUIRED");
    expect(rels(read)).toEqual(["payer-action", "self"]);
    expect(body(read)).toHaveProperty("create_time");
    expect(body(read)).not.toHaveProperty("payer");
    expect(body(read)).not.toHaveProperty("update_time");
  });

  it.each(["capture", "authorize"] as const)(
    "refuses a %s before the buyer acts with ORDER_NOT_APPROVED, naming payer-action and not 3D Secure",
    async (action) => {
      const created = await walletOrder(
        { return_url: RETURN_URL },
        action === "capture" ? "CAPTURE" : "AUTHORIZE",
      );
      const id = String(body(created).id);

      const refused = await call("POST", [
        "v2",
        "checkout",
        "orders",
        id,
        action,
      ]);
      expect(refused.status).toBe(422);
      expect(detail(refused).issue).toBe("ORDER_NOT_APPROVED");
      expect(detail(refused).description).toContain("payer-action link");
      expect(detail(refused).description).not.toMatch(/3D Secure/);
    },
  );

  it("still parks the order when experience_context names no urls, and redirects nowhere", async () => {
    const created = await walletOrder({ user_action: "PAY_NOW" });
    const id = String(body(created).id);
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(approvalContext.getApprovalContext(id)).toEqual({});

    const approved = await approval.approveOrderAction(id);
    expect(approved).toEqual({
      success: true,
      message: expect.stringContaining(`order ${id} is APPROVED`),
      returnUrl: undefined,
    });
  });

  it("takes each url from experience_context first and application_context second", async () => {
    const created = await createOrder({
      payment_source: {
        paypal: { experience_context: { return_url: RETURN_URL } },
      },
      application_context: {
        return_url: "https://shop.example.com/legacy/return",
        cancel_url: CANCEL_URL,
      },
    });
    expect(
      approvalContext.getApprovalContext(String(body(created).id)),
    ).toEqual({ returnUrl: RETURN_URL, cancelUrl: CANCEL_URL });
  });
});

describe("a create with no payment_source, unchanged by #838", () => {
  it.each([
    ["CAPTURE", "capture"],
    ["AUTHORIZE", "authorize"],
  ] as const)(
    "answers 201 CREATED with approve, update and %s",
    async (intent, rel) => {
      const created = await createOrder({}, intent);
      expect(created.status).toBe(201);
      expect(body(created).status).toBe("CREATED");
      expect(rels(created)).toEqual(["approve", rel, "self", "update"].sort());
    },
  );

  it("redirects to the deprecated application_context's return_url alone", async () => {
    const created = await createOrder({
      application_context: { return_url: RETURN_URL, cancel_url: CANCEL_URL },
    });
    const id = String(body(created).id);

    const approved = await approval.approveOrderAction(id);
    expect(approved).toEqual({
      success: true,
      message: expect.stringContaining(`order ${id} is APPROVED`),
      returnUrl: `${RETURN_URL}?token=${id}&PayerID=MOCKPAYER123`,
    });
  });

  it("refuses a capture before approval with ORDER_NOT_APPROVED naming the approve link", async () => {
    const created = await createOrder({});
    const id = String(body(created).id);
    const refused = await call("POST", [
      "v2",
      "checkout",
      "orders",
      id,
      "capture",
    ]);
    expect(refused.status).toBe(422);
    expect(detail(refused).issue).toBe("ORDER_NOT_APPROVED");
    expect(detail(refused).description).toContain("approve link");
  });
});

describe("a 3D Secure step-up card, refused the same way by capture and authorize", () => {
  // PayPal's test case 7: the successful step-up, so a challenge is pending.
  const STEP_UP_CARD = { number: "4868719166101368", expiry: "2030-01" };

  it.each(["capture", "authorize"] as const)(
    "refuses a %s before the challenge with PAYER_ACTION_REQUIRED",
    async (action) => {
      const created = await createOrder(
        { payment_source: { card: STEP_UP_CARD } },
        action === "capture" ? "CAPTURE" : "AUTHORIZE",
      );
      expect(created.status).toBe(201);
      expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
      const id = String(body(created).id);

      const refused = await call("POST", [
        "v2",
        "checkout",
        "orders",
        id,
        action,
      ]);
      expect(refused.status).toBe(422);
      expect(detail(refused).issue).toBe("PAYER_ACTION_REQUIRED");
      expect(detail(refused).description).toContain("3D Secure");
      expect(detail(refused).description).toContain(`then ${action}`);
    },
  );
});
