/**
 * The MCP tool HANDLERS, driven through the real dispatcher.
 *
 * tests/unit/mcp-tools.test.ts holds the other half: the advertised schema of
 * every tool, asserted without invoking anything. This file is the half that
 * runs the handlers — `lib/mcp/tools.ts` was 21% covered and 41 of its 49
 * branches were missed, and the only suite touching it was e2e (#310).
 *
 * What an agent observes is the JSON-RPC reply, so every case here goes in as
 * a `tools/call` message through `handleMessage(message, TOOLS)` and reads the
 * result out of the envelope. No transport stub, no stubbed action, no faked
 * store: the state is seeded through PayPal Emulator's own stores and entry points,
 * because a handler that refuses correctly against a stub proves nothing about
 * a handler that refuses against a real `state.json`.
 *
 * The refusals are the valuable half. The caller is an agent, and a plausible
 * wrong answer gets ACTED ON: "sync said no" that quietly flipped the data
 * source to "real" is an agent pointed at live PayPal by a call that failed,
 * and it would look green from the outside. So each refusal is asserted on the
 * envelope the agent reads AND on the state the refusal must not have moved.
 *
 * Two cases deliberately NOT here: an unknown tool name and an undeclared
 * argument. Both live in `e2e/mcp.spec.ts` at the real HTTP transport, which
 * is the honest place for a protocol-level fault; repeating them here would be
 * noise, not coverage.
 *
 * `environment: null`, not `"offline"`: PAYPAL_EMULATOR_OFFLINE=1 makes
 * `pinnedOfflineByEnv()` true, and both sync entry points then RESEED the
 * samples and answer success (app/actions/sync.ts:205, :348) — the refusal
 * branches this file is about are unreachable under the pin. With the pin
 * absent and no profile stored, offline is still where PayPal Emulator resolves to
 * (lib/state-store's envForDataSource), which is exactly the state a developer
 * lands in from "Start offline instead".
 *
 * The file's state moves ONE WAY, as tests/unit/action-offline-guards.test.ts
 * does for the same reason: the empty-directory reads have to run before
 * anything seeds the offline store, and the stored-profile block has to run
 * after everything that asserts the no-profile refusals. The blocks are in
 * that order and each says what it changes.
 *
 * Nothing here may reach the network — `tests/setup.ts` guards the data
 * directory and child processes but NOT `fetch`, so the trap below is what
 * makes that a check rather than a hope. Every handler called here is one
 * whose work is local: no `create_order`, no health or dashboard read, no
 * catalog, tunnel or poller start.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  tempDataDir,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PROFILE_LABEL,
} from "../support/temp-data-dir";
import { recordFetch } from "../support/fetch-recorder";
import { handleMessage } from "@/lib/mcp/server";
import { TOOLS } from "@/lib/mcp/tools";
import {
  PAYMENT_SOURCES,
  type StoredPayment,
  type WebhookEvent,
} from "@/types";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";

tempDataDir("mcp-tool-contracts", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

// revalidatePath needs a Next request context; `set_mode offline` refreshes
// the dashboard after it has done its work, so stub it rather than boot a
// server. Same stub, same reason, as the other action-driving unit specs.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred, as every store-touching spec here does it: a static import would
// be hoisted above the tempDataDir() call, so these modules would first read
// the data directory before it is set. Belt and braces since #285, which made
// that resolution per use.
const { getDataSource, setDataSource } = await import("@/lib/state-store");
const { NO_SANDBOX_CREDENTIALS_MESSAGE, addCredentialProfile } =
  await import("@/lib/credential-profiles");

// ─── The reply an agent reads ─────────────────────────────────────────────────

/** A `tools/call` result in MCP's shape, as the dispatcher builds it. */
interface ToolCallResult {
  content: { type: string; text: string }[];
  isError: boolean;
}

/**
 * The dispatcher answers `unknown`, so the envelope is narrowed here rather
 * than asserted: a protocol error and a tool result are different answers to
 * a `tools/call`, and reading one as the other is precisely the confusion
 * these cases exist to catch.
 */
function isToolCallResult(value: unknown): value is ToolCallResult {
  if (typeof value !== "object" || value === null) return false;
  if (!("isError" in value) || typeof value.isError !== "boolean") return false;
  if (!("content" in value) || !Array.isArray(value.content)) return false;
  const blocks: unknown[] = value.content;
  return blocks.every(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      typeof block.type === "string" &&
      "text" in block &&
      typeof block.text === "string",
  );
}

let lastCallId = 0;

/**
 * Send one `tools/call` through the real dispatcher and hand back the tool
 * result. A protocol-level answer (an error object, a dropped reply, a reply
 * correlated with another request) is not a tool outcome, so it fails the
 * case here rather than being read as one.
 */
async function callTool(
  name: string,
  args?: Record<string, unknown>,
): Promise<ToolCallResult> {
  lastCallId += 1;
  const id = lastCallId;
  const response = await handleMessage(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    },
    TOOLS,
  );
  if (response === null || response.id !== id) {
    throw new Error(
      `tools/call ${name} was not answered to its own id: ${JSON.stringify(response)}`,
    );
  }
  if (!isToolCallResult(response.result)) {
    throw new Error(
      `tools/call ${name} answered no tool result: ${JSON.stringify(response.error ?? response.result)}`,
    );
  }
  return response.result;
}

/** The single text block of a result — what the agent actually reads. */
function textOf(result: ToolCallResult): string {
  expect(result.content).toHaveLength(1);
  const [block] = result.content;
  if (block === undefined) throw new Error("a tool result with no content");
  expect(block.type).toBe("text");
  return block.text;
}

/**
 * The JSON body of a successful result, read as the shape the handler's own
 * signature promises (`list_payments` is annotated `StoredPayment[]` in
 * lib/mcp/tools.ts). Left `unknown` where the handler returns an inline
 * object, so the assertion names the fields instead of a retyped interface
 * drifting beside the source.
 */
function payloadOf<T = unknown>(result: ToolCallResult): T {
  const text = textOf(result);
  expect(result.isError).toBe(false);
  return JSON.parse(text);
}

/** The whole refusal envelope, message included, as one assertion. */
function expectRefusal(result: ToolCallResult, text: string): void {
  expect(result).toEqual({ content: [{ type: "text", text }], isError: true });
}

beforeAll(async () => {
  // Any request means a guard did not fire: every tool called here answers
  // from local state, and the emulator (127.0.0.1) goes through fetch just as
  // PayPal's sandbox host does, so "nothing reached fetch" is the assertion.
  recordFetch(() => {
    throw new Error("a network call was made where none is allowed");
  });
  // What loadMockData records, chosen here the way "Start offline instead"
  // chooses it: "mock" is a decision, and `null` (never chosen) would let a
  // fail-open flip to "real" pass as "unchanged".
  await setDataSource("mock");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

// ─── Reads on a data directory nothing has written to ─────────────────────────
//
// First, because the sample seed is one way: `set_mode offline` below fills
// the offline store, and "answers empty rather than fabricating rows" is only
// assertable before it.

describe("reads on an empty data directory", () => {
  it("reports zero profiles and a null active profile, the state every sandbox-only tool refuses on", async () => {
    // lib/mcp/tools.ts:140-145 is the contract: null is "nothing is stored",
    // not "one is stored and unnamed". An agent reads this before it calls
    // sync or set_mode, so the refusals below have to be visible from here.
    expect(payloadOf(await callTool("get_status"))).toMatchObject({
      profileCount: 0,
      activeProfile: null,
      mode: "offline",
      offline: true,
    });
  });

  it("answers list_invoices empty before the offline store is seeded, rather than sample rows", async () => {
    // The emulator's Invoicing store is read straight by the handler. Empty
    // is the honest answer on a fresh install, and an agent that was handed
    // fabricated invoices would send one of them to a recipient.
    expect(payloadOf(await callTool("list_invoices"))).toEqual([]);
  });

  it("sends every row's provenance over the wire, which decides whether the other tools count it", async () => {
    const rows = payloadOf<StoredPayment[]>(await callTool("list_payments"));

    expect(rows.length).toBeGreaterThan(1);
    // `source` is the field the description spends a paragraph on, because
    // only `reporting` and `emulator` are counted in the totals the other
    // tools report: an agent that cannot see the provenance cannot tell why
    // a row here is missing from `get_dashboard_stats`. The annotation on
    // the handler makes a projection that drops it a type error, but the
    // wire is where an agent reads it, and `asText` stringifies whatever
    // the handler returned — so this is the layer that holds the field
    // arriving at all, on every row rather than on the first.
    for (const row of rows) {
      expect(PAYMENT_SOURCES).toContain(row.source);
    }
    // Not asserted here: that both `kind` values appear. It is a fact about
    // the sample set, `StoredPayment` already makes the union exhaustive,
    // and tests/unit/paypal-read-model.test.ts holds the dataset choice for
    // `listPayments` itself.
  });

  it("treats a limit of zero as the default, not as an empty answer", async () => {
    // The boundary limitArg implements and the schema advertises (minimum 1,
    // default 50). An empty answer here reads to an agent as "this account
    // has no payments", which is a different fact from "you asked for none".
    const defaulted = payloadOf<StoredPayment[]>(
      await callTool("list_payments"),
    ).length;

    expect(
      payloadOf<StoredPayment[]>(await callTool("list_payments", { limit: 1 })),
    ).toHaveLength(1);
    expect(
      payloadOf<StoredPayment[]>(await callTool("list_payments", { limit: 0 })),
    ).toHaveLength(defaulted);
    // No `-5` row beside it: the same `floored < 1` branch in
    // lib/mcp/validate.ts answers both, and tests/unit/mcp-validate.test.ts
    // holds `limitArg`'s own negative and fractional inputs. What this case
    // adds is that the handler routes `limit` through `limitArg` at all: a
    // handler passing `args.limit` straight to `listPayments` answers 0
    // with an empty list.
  });
});

// ─── Refusals with nothing stored to authenticate as ──────────────────────────

describe("refusals when no sandbox profile is stored", () => {
  it("refuses sync with the add-a-sandbox message and does not flip the data source to real", async () => {
    const result = await callTool("sync");

    expectRefusal(result, NO_SANDBOX_CREDENTIALS_MESSAGE);
    // The boundary that matters more than the wording: with nothing to
    // authenticate as, the refusal must leave PayPal Emulator in the samples. A flip
    // on the way out is an agent pointed at live PayPal by a failed call.
    expect(await getDataSource()).toBe("mock");
  });

  it("refuses a single-type sync the same way, on its own guard", async () => {
    // app/actions/sync.ts:353 is a separate check from syncAll's, and the
    // handler reaches it through its own reqEnum branch — a `type` that
    // validates must not buy a way past the credential guard.
    const result = await callTool("sync", { type: "transactions" });

    expectRefusal(result, NO_SANDBOX_CREDENTIALS_MESSAGE);
    expect(await getDataSource()).toBe("mock");
  });

  it("refuses set_mode sandbox with the same message and stays in the samples", async () => {
    const result = await callTool("set_mode", { mode: "sandbox" });

    expectRefusal(result, NO_SANDBOX_CREDENTIALS_MESSAGE);
    expect(await getDataSource()).toBe("mock");
  });

  it("names the missing argument instead of defaulting it", async () => {
    // set_mode validates before its first `await import`, so this case
    // reaches no store and no action at all: reqEnum throws on the way in.
    // A defaulted `mode` would pick a mode the agent never asked for.
    const result = await callTool("set_mode", {});

    expectRefusal(result, "Missing required argument: mode");
  });

  it("still accepts set_mode offline, so the refusals are the credential guard and not a broken tool", async () => {
    // Runs last in this block: it seeds the offline store, which is why the
    // empty-store read above is asserted before it.
    const result = await callTool("set_mode", { mode: "offline" });

    expect(payloadOf(result)).toEqual({ success: true, mode: "offline" });
    expect(await getDataSource()).toBe("mock");
  });
});

// ─── Offline by choice, with a profile stored ─────────────────────────────────

describe("sync when offline is a choice and a sandbox profile is stored", () => {
  beforeAll(async () => {
    // The state a developer reaches by starting offline and then saving a
    // sandbox app: stored through the real profile store, not a hand-written
    // state.json. One way, so this block is last in the file.
    const added = await addCredentialProfile({
      label: TEST_PROFILE_LABEL,
      clientId: TEST_CLIENT_ID,
      secret: TEST_CLIENT_SECRET,
    });

    expect(added).toEqual({ id: expect.any(String) });
    expect(await getDataSource()).toBe("mock");
  });

  it("asks for exitOffline confirmation rather than leaving offline unprompted", async () => {
    const result = await callTool("sync");

    expect(result.isError).toBe(true);
    // The other half of the same guard, and it must name the thing that has
    // to change: an agent told to "add a sandbox" when it already has one
    // would go and add a second.
    expect(textOf(result)).toMatch(
      /parked in offline mode[\s\S]*exitOffline:true to confirm/,
    );
    expect(textOf(result)).not.toContain(NO_SANDBOX_CREDENTIALS_MESSAGE);
    // Refused before the action ran, so the mode the developer is working in
    // is untouched.
    expect(await getDataSource()).toBe("mock");
  });
});

// ─── list_webhook_events on the seeded samples ───────────────────────────────
//
// Here rather than in e2e/mcp.spec.ts (#1267): that spec shares a database
// with every earlier spec, whose deliveries push the seeded rows (the oldest)
// off the tool's newest-200 page. This data dir holds the samples and nothing
// else, so the three known outcomes are always on it.

/**
 * The seeded delivery with this id, or a failure that names it. A lookup
 * that throws rather than `?.` on every line: a missing row has to fail
 * here, not pass every assertion below it vacuously.
 */
function seededDelivery(events: WebhookEvent[], id: string): WebhookEvent {
  const row = events.find((e) => e.id === id);
  if (!row) {
    throw new Error(`seeded delivery ${id} is not in list_webhook_events`);
  }
  return row;
}

describe("list_webhook_events", () => {
  it("keeps each delivery's own outcome: a handler 500 is FAILED, not BLOCKED, and 503 then 200 is one retry", async () => {
    const events = payloadOf<WebhookEvent[]>(
      await callTool("list_webhook_events", { limit: 200 }),
    );

    // Forwarded, handler answered 2xx, one attempt: DELIVERED, no retry.
    const delivered = seededDelivery(events, SAMPLE_EVENTS.captureCompleted);
    expect(delivered.status).toBe("DELIVERED");
    expect(delivered.retries).toBe(0);

    // Forwarded and refused by the handler (500) is FAILED, not BLOCKED:
    // PayPal Emulator did relay it, so blockReason stays null. Reporting a handler's
    // own 500 as "PayPal Emulator refused to forward this" sends the developer to the
    // wrong end of the wire.
    const failed = seededDelivery(events, SAMPLE_EVENTS.captureDenied);
    expect(failed.status).toBe("FAILED");
    expect(failed.blockReason).toBeNull();

    // 503 then 200: the outcome is the LAST attempt's, and `retries` counts
    // retries rather than attempts, so two attempts is one retry.
    const retried = seededDelivery(events, SAMPLE_EVENTS.subscriptionCancelled);
    expect(retried.status).toBe("DELIVERED");
    expect(retried.retries).toBe(1);
    expect(retried.attempts.map((a) => a.httpStatus)).toEqual([503, 200]);

    // The other states stay independent of that outcome: a seeded delivery
    // is paypal-emulator-signed and never reported as PayPal-verified, it was applied
    // to PayPal Emulator's own tables, and it carries its OWN body — the envelope ids
    // match the row, which is what a positional body lookup would break.
    expect(delivered.verification).toBe("paypal-emulator-signed");
    expect(delivered.processed).toBe(true);
    expect(delivered.payload.id).toBe(SAMPLE_EVENTS.captureCompleted);
    expect(delivered.payload.event_type).toBe(delivered.type);
  });
});
