/**
 * The two routes behind PayPal Emulator's v6 web SDK shim (#620).
 *
 *   - `core` serves the script: JavaScript, never cached, marked as PayPal Emulator's,
 *     and pointed at the origin the page loaded it from.
 *   - `approval` is the one PayPal Emulator endpoint a developer's page fetches from
 *     its own origin, so it is the one place PayPal Emulator sends CORS headers. The
 *     boundaries that matter: a loopback Origin is echoed (never `*`), any
 *     other Origin is refused before anything is read, and refusals carry the
 *     headers too, so the shim can show the developer why.
 *
 * The browser round trip that uses both is e2e/sdk-shim.spec.ts.
 *
 * @route /api/sdk-shim/v6/[revision]/core
 * @route /api/sdk-shim/v6/[revision]/approval
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as CoreRoute from "@/app/api/sdk-shim/v6/[revision]/core/route";
import type * as ApprovalRoute from "@/app/api/sdk-shim/v6/[revision]/approval/route";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type { SdkShimApproval } from "@/lib/sdk-shim/protocol";

tempDataDir("sdk-shim-routes", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let core: typeof CoreRoute;
let approval: typeof ApprovalRoute;
let handlers: typeof HandlersModule;
let bearer: string;

// Imported after tempDataDir has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory, the pattern every store-touching unit file here follows.
beforeAll(async () => {
  core = await import("@/app/api/sdk-shim/v6/[revision]/core/route");
  approval = await import("@/app/api/sdk-shim/v6/[revision]/approval/route");
  handlers = await import("@/lib/emulator/handlers");
  const { issueToken } = await import("@/lib/emulator/auth");
  bearer = issueToken().accessToken;
});

function ctx(revision = "1") {
  return { params: Promise.resolve({ revision }) };
}

const APP = "http://localhost:8080";

function askApproval(token: string, origin: string | null = APP): Request {
  return loopbackRequest(`/api/sdk-shim/v6/1/approval?token=${token}`, "GET", {
    headers: origin ? { origin } : {},
  });
}

async function emulator(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<Record<string, unknown>> {
  const res = await handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    query,
    { headers: new Headers({ authorization: `Bearer ${bearer}` }) },
  );
  expect(res.status).toBeLessThan(300);
  return (res.body ?? {}) as Record<string, unknown>;
}

async function buyerApproves(id: string): Promise<void> {
  await emulator("GET", ["approve"], {}, new URLSearchParams({ token: id }));
}

describe("GET core", () => {
  it("serves the shim as JavaScript, uncached, marked as PayPal Emulator's, pointed at the origin that asked", async () => {
    const res = await core.GET(
      // Built by hand, not with loopbackRequest: the script's paypalEmulatorOrigin
      // comes from the requesting URL, and this case asserts that with a
      // 127.0.0.1 address rather than the helper's localhost one.
      new Request("http://127.0.0.1:2999/api/sdk-shim/v6/1/core", {
        headers: { host: "127.0.0.1:2999" },
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-paypal-emulator-sdk-shim")).toBe("v6/1");
    const script = await res.text();
    expect(script).toContain("Not PayPal's SDK");
    expect(script).toContain('"paypalEmulatorOrigin":"http://127.0.0.1:2999"');
    expect(script).toContain(
      '"approvalUrl":"http://127.0.0.1:2999/api/sdk-shim/v6/1/approval"',
    );
    expect(script).toContain('"unavailable":null');
  });

  it("answers a revision it does not serve with a 404 naming the one it does", async () => {
    const res = await core.GET(
      loopbackRequest("/api/sdk-shim/v6/0/core"),
      ctx("0"),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(
      "http://localhost:2999/api/sdk-shim/v6/1/core",
    );
  });
});

describe("GET approval: CORS", () => {
  it("echoes a loopback Origin, never *, and varies on it", async () => {
    const created = await emulator("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "5.00" } }],
    });
    const res = await approval.GET(askApproval(String(created.id)), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
    expect(res.headers.get("vary")).toBe("Origin");
  });

  it("refuses a page off this machine before reading anything, with no CORS grant", async () => {
    const res = await approval.GET(
      askApproval("ORD-ANY", "https://attacker.example"),
      ctx(),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(((await res.json()) as { name: string }).name).toBe(
      "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    );
  });

  it("answers a caller with no Origin (curl, a server) without a CORS grant", async () => {
    const res = await approval.GET(askApproval("ORD-NONE", null), ctx());
    expect(res.status).toBe(404);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("sends the CORS grant on refusals too, so the shim can read why", async () => {
    const res = await approval.GET(askApproval("ORD-NOPE"), ctx());
    expect(res.status).toBe(404);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_TOKEN_NOT_FOUND",
      message: expect.stringContaining("ORD-NOPE"),
    });
  });

  it("answers a loopback preflight with GET only, and refuses any other", async () => {
    const preflight = (origin: string) =>
      approval.OPTIONS(
        loopbackRequest("/api/sdk-shim/v6/1/approval", "OPTIONS", {
          headers: { origin, "access-control-request-method": "GET" },
        }),
      );
    const local = preflight(APP);
    expect(local.status).toBe(204);
    expect(local.headers.get("access-control-allow-origin")).toBe(APP);
    expect(local.headers.get("access-control-allow-methods")).toBe("GET");
    expect(preflight("https://attacker.example").status).toBe(403);
  });
});

describe("GET approval: what counts as approved", () => {
  it("an order: not approved until the buyer approves it", async () => {
    const created = await emulator("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "12.00" } }],
    });
    const id = String(created.id);
    const read = async () =>
      (await (
        await approval.GET(askApproval(id), ctx())
      ).json()) as SdkShimApproval;

    expect(await read()).toEqual({
      token: id,
      kind: "order",
      approved: false,
    });
    await buyerApproves(id);
    expect(await read()).toEqual({ token: id, kind: "order", approved: true });
  });

  it("a PayPal setup token: not approved until the buyer approves it", async () => {
    const created = await emulator("POST", ["v3", "vault", "setup-tokens"], {
      payment_source: {
        paypal: {
          usage_type: "MERCHANT",
          experience_context: { vault_instruction: "ON_PAYER_APPROVAL" },
        },
      },
    });
    const id = String(created.id);
    const read = async () =>
      (await (
        await approval.GET(askApproval(id), ctx())
      ).json()) as SdkShimApproval;

    expect(await read()).toEqual({
      token: id,
      kind: "setup-token",
      approved: false,
    });
    await buyerApproves(id);
    expect(await read()).toEqual({
      token: id,
      kind: "setup-token",
      approved: true,
    });
  });

  it.each([
    ["no token", ""],
    ["a blank token", "%20"],
  ])("refuses %s with a 400", async (_, token) => {
    const res = await approval.GET(askApproval(token), ctx());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_MISSING_TOKEN",
    });
  });

  it("answers a revision it does not serve with a 404", async () => {
    const res = await approval.GET(askApproval("ORD-ANY"), ctx("2"));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { name: string }).name).toBe(
      "PAYPAL_EMULATOR_SDK_SHIM_REVISION",
    );
  });
});
