/**
 * `SandboxResult.delivery` (#1248): the one delivery a normal-mode
 * `sandboxFireMockWebhook` made, which Connect's "Fire at my handler"
 * renders as `HTTP 200 · 42 ms` with a link to the stored event.
 *
 * Asserted through the real action and the real store, with the developer's
 * handler stubbed at `fetch`: the event id must be the one the Webhooks
 * drawer opens, the status the handler's, and the answer the one the
 * attempt recorded (#1220). A refusal sent nothing, so it carries none.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { recordFetch } from "../support/fetch-recorder";
import { WEBHOOK_EVENTS } from "@/types";
import type * as SandboxActions from "@/app/actions/sandbox";
import type * as StoreModule from "@/lib/webhook-store";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The actions refuse a non-local caller (assertLocalRequest, #525).
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("fire-delivery-result", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const FORWARD_URL = "http://127.0.0.1:59996/api/webhooks/paypal";
const EVENT = WEBHOOK_EVENTS.CAPTURE_COMPLETED;

let sandbox: typeof SandboxActions;
let store: typeof StoreModule;

beforeAll(async () => {
  sandbox = await import("@/app/actions/sandbox");
  store = await import("@/lib/webhook-store");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("with a forward target", () => {
  beforeAll(() => {
    process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
  });

  afterAll(() => {
    delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
  });

  it("reports a delivered event with its stored id, status, latency and answer", async () => {
    recordFetch(() => Response.json({ received: true }, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(EVENT);

    expect(result.success).toBe(true);
    const delivery = result.delivery;
    expect(delivery).toMatchObject({
      status: 200,
      targetUrl: FORWARD_URL,
      response: { body: '{"received":true}', truncated: false },
    });
    expect(delivery?.latencyMs).toBeGreaterThanOrEqual(0);
    // The id the drawer's ?event= opens: the stored row's.
    const row = await store.getEvent(delivery?.eventId ?? "");
    expect(row?.type).toBe(EVENT);
    expect(row?.attempts.at(-1)?.status).toBe(200);
  });

  it("reports a rejected delivery as a failure, with the status and the answer", async () => {
    recordFetch(() => new Response("boom", { status: 500 }));
    const result = await sandbox.sandboxFireMockWebhook(EVENT);

    expect(result.success).toBe(false);
    expect(result.delivery).toMatchObject({
      status: 500,
      response: { body: "boom" },
    });
    expect(await store.getEvent(result.delivery?.eventId ?? "")).not.toBeNull();
  });

  it("reports an unanswered delivery with no status, and still stores it", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const result = await sandbox.sandboxFireMockWebhook(EVENT);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Your app did not answer that delivery\./);
    expect(result.error).toContain("fetch failed");
    expect(result.delivery?.status).toBeNull();
    expect(result.delivery).not.toHaveProperty("response");
    expect(await store.getEvent(result.delivery?.eventId ?? "")).not.toBeNull();
  });

  it("boundary: the other delivery modes keep their console report and set none", async () => {
    recordFetch(() => new Response(null, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(EVENT, undefined, {
      mode: "duplicate",
    });

    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("delivery");
  });

  it("boundary: a refused argument sends nothing and reports no delivery", async () => {
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(
      "PAYMENT.CAPTURE.INVENTED",
    );

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("delivery");
    expect(calls).toHaveLength(0);
  });
});

it("boundary: no forward target refuses with nothing sent and no delivery", async () => {
  const calls = recordFetch(() => new Response(null, { status: 200 }));
  const result = await sandbox.sandboxFireMockWebhook(EVENT);

  expect(result.success).toBe(false);
  expect(result.error).toMatch(/^No forward target is set/);
  expect(result).not.toHaveProperty("delivery");
  expect(calls).toHaveLength(0);
});
