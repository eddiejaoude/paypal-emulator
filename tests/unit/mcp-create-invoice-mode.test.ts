/**
 * The MCP `create_invoice` tool writes only where invoices live (#668).
 *
 * Invoices exist only in `offline.db`: PayPal Emulator's sync does not mirror PayPal's
 * Invoicing API. `create_invoice` is the one invoice write that drives the
 * emulator's handler without a Server Action in between, and that handler
 * writes through whichever database is current. On the sandbox target that
 * is the sandbox app's own file, so the tool has to refuse there the way the
 * invoice Server Actions do, and still create a draft offline.
 *
 * Both halves are asserted on what a developer would observe: the files the
 * Invoices page reads, and the webhook the emulator fires.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import type * as EmulatorEvents from "@/lib/emulator/events";
import type { DataSource, DbEnv } from "@/lib/state-store";
import { INVOICE_OFFLINE_ONLY, snapshotRefusal } from "@/lib/mode-copy";
import { WEBHOOK_EVENTS } from "@/types";

tempDataDir("mcp-create-invoice-mode", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

// Store-touching modules below are imported deferred, as every store-backed
// unit file here does: a static import would be hoisted above tempDataDir().
//
// Wrapped, not replaced: the real emitter still records the event, and the
// spy is how a fire-and-forget call is observed without a timing guess.
vi.mock("@/lib/emulator/events", async (importOriginal) => {
  const actual = await importOriginal<typeof EmulatorEvents>();
  return { ...actual, fireWebhook: vi.fn(actual.fireWebhook) };
});

const SANDBOX: DbEnv = { sandbox: TEST_PROFILE_ID };

const ARGS = {
  recipientEmail: "buyer@example.com",
  itemName: "Synthetic item",
  amount: "12.00",
};

/** The registry's tool, loaded after tempDataDir has pointed the data dir. */
async function createInvoiceTool() {
  const { TOOLS } = await import("@/lib/mcp/tools");
  const tool = TOOLS.find((candidate) => candidate.name === "create_invoice");
  if (!tool) throw new Error("create_invoice is not registered");
  return tool;
}

/** Invoice ids in one database file, as the Invoices page would list them. */
async function invoiceIds(env: DbEnv): Promise<string[]> {
  const { withDbEnv } = await import("@/lib/db");
  const { getInvoices } = await import("@/lib/invoice-store");
  const invoices = await withDbEnv(env, () => getInvoices());
  return invoices.map((invoice) => invoice.id).sort();
}

async function setSource(value: DataSource): Promise<void> {
  const { setDataSource } = await import("@/lib/state-store");
  await setDataSource(value);
}

/**
 * Any network call means a gate failed: a regressed refusal runs the handler
 * to completion and its webhook delivery reaches fetch. Throwing, not passing
 * through, so the test cannot touch the network on its way to failing (the
 * same trap tests/unit/action-offline-guards.test.ts sets).
 */
const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
  throw new Error(
    "network call reached fetch: the create_invoice gate did not fire",
  );
});

afterEach(async () => {
  const events = await import("@/lib/emulator/events");
  vi.mocked(events.fireWebhook).mockClear();
  fetchSpy.mockClear();
});

afterAll(() => {
  fetchSpy.mockRestore();
});

describe("create_invoice", () => {
  it("boundary: refuses on the sandbox target and writes nothing anywhere", async () => {
    await setSource("real");
    const { getMode } = await import("@/lib/env");
    // The precondition: without it this case would pass for a reason that
    // has nothing to do with the mode gate.
    expect(await getMode()).toBe("sandbox");
    const sandboxBefore = await invoiceIds(SANDBOX);
    const offlineBefore = await invoiceIds("offline");

    const tool = await createInvoiceTool();
    // An agent must not read a refusal as a success, so it REJECTS, with
    // the sentence the invoice Server Actions refuse with.
    await expect(tool.handler(ARGS)).rejects.toThrow(INVOICE_OFFLINE_ONLY);

    expect(await invoiceIds(SANDBOX)).toEqual(sandboxBefore);
    expect(await invoiceIds("offline")).toEqual(offlineBefore);
    const events = await import("@/lib/emulator/events");
    expect(events.fireWebhook).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("precedence: in the sandbox snapshot, refuses with the snapshot sentence, not the offline-only one", async () => {
    await setSource("snapshot");
    const { getMode } = await import("@/lib/env");
    const { sandboxSnapshotActive } = await import("@/lib/state-store");
    // Both gates would refuse here; the snapshot's sentence has to win
    // because it names the one way out of that state.
    expect(sandboxSnapshotActive()).toBe(true);
    expect(await getMode()).not.toBe("offline");
    const sandboxBefore = await invoiceIds(SANDBOX);
    const offlineBefore = await invoiceIds("offline");

    const tool = await createInvoiceTool();
    const refusal = tool.handler(ARGS);
    await expect(refusal).rejects.toThrow(
      snapshotRefusal("Creating an invoice"),
    );
    await expect(refusal).rejects.not.toThrow(INVOICE_OFFLINE_ONLY);

    expect(await invoiceIds(SANDBOX)).toEqual(sandboxBefore);
    expect(await invoiceIds("offline")).toEqual(offlineBefore);
    const events = await import("@/lib/emulator/events");
    expect(events.fireWebhook).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("happy path: offline, creates a draft and fires INVOICING.INVOICE.CREATED", async () => {
    await setSource("mock");
    const { getMode } = await import("@/lib/env");
    expect(await getMode()).toBe("offline");
    const sandboxBefore = await invoiceIds(SANDBOX);
    const offlineBefore = await invoiceIds("offline");

    const tool = await createInvoiceTool();
    const created = await tool.handler(ARGS);

    const offlineAfter = await invoiceIds("offline");
    const added = offlineAfter.filter((id) => !offlineBefore.includes(id));
    expect(added).toHaveLength(1);
    const [id] = added;
    expect(created).toMatchObject({ id, status: "DRAFT" });
    expect(await invoiceIds(SANDBOX)).toEqual(sandboxBefore);
    const events = await import("@/lib/emulator/events");
    expect(events.fireWebhook).toHaveBeenCalledWith(
      WEBHOOK_EVENTS.INVOICE_CREATED,
      expect.objectContaining({ id }),
    );
  });

  it("records the draft's POST on API Requests as an MCP tool's call (#1239)", async () => {
    await setSource("mock");
    const { handleMessage } = await import("@/lib/mcp/server");
    const { TOOLS } = await import("@/lib/mcp/tools");
    const { getApiLogs } = await import("@/lib/api-log-store");
    const before = (await getApiLogs(50)).map((log) => log.id);

    const reply = await handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_invoice", arguments: ARGS },
      },
      TOOLS,
    );
    expect(reply?.error).toBeUndefined();

    const added = (await getApiLogs(50)).filter(
      (log) => !before.includes(log.id),
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      method: "POST",
      path: "/v2/invoicing/invoices",
      status: 201,
      target: "emulator",
      origin: "mcp",
    });
    expect(JSON.parse(added[0]?.requestBody ?? "{}")).toMatchObject({
      primary_recipients: [
        { billing_info: { email_address: "buyer@example.com" } },
      ],
    });
  });
});
