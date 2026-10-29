/**
 * `assertLocalRequest` (app/actions/result) and the destructive Server
 * Actions that call it: the factory reset, and the two that own the Cloudflare
 * Quick Tunnel — the thing that exposes this machine in the first place.
 *
 * Why each action is asserted rather than only the helper: the gate has to be
 * the FIRST statement, before the delete or the spawn, and a helper test
 * cannot show that. Each case therefore proves two things — the refusal, and
 * that the work behind it never ran.
 *
 * Unit-tested rather than driven over HTTP for the same reason
 * local-control-gate.test.ts is: the tunnel host gate (proxy.ts) answers a
 * non-loopback Host with an empty 404 before any action runs, so the action's
 * own refusal is only reachable from here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TunnelState } from "@/types";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

tempDataDir("destructive-gate", { environment: "offline" });

// The actions are imported INSIDE each test, the deferred-import pattern
// tempDataDir documents: the temp dir is in place before the modules under
// it first read their data-dir paths. Belt and braces since #285, when those
// paths stopped being captured at module load and started resolving per use.

/** The headers the mocked `headers()` answers with for the next call. */
let requestHeaders: Record<string, string> = {};

vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
}));

// Every action under test revalidates; none of them reaches the assertion
// through it, so the Next request context it needs is stubbed away.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// ─── The work each action guards ─────────────────────────────────────────────

const resetAllPayPalEmulatorData = vi.fn(async () => ({
  env: "offline" as const,
  backup: null,
  removedFiles: [],
}));
/**
 * The scoped delete behind `removeObservedPayment`, and the lookup in front
 * of it. Both are mocked here for the same reason the wipe is: this file's
 * subject is the gate, and what the statement itself refuses to match is
 * pinned against a real database in tests/unit/payment-provenance.test.ts.
 */
const forgetObservedPayment = vi.fn(async (_rowKey: string) => true);
let storedPayment: { id: string; source: string } | null = null;
vi.mock("@/lib/sync-store", () => ({
  resetAllPayPalEmulatorData: () => resetAllPayPalEmulatorData(),
  forgetObservedPayment: (rowKey: string) => forgetObservedPayment(rowKey),
  getPaymentById: async () => storedPayment,
}));

// The reload of the offline samples that `resetAllData` now runs before it
// revalidates, so no render can arrive on the store it just emptied
// (app/actions/reset.ts). Mocked for the same reason the wipe above is: this
// file's subject is the gate in front of the work, and the real seeder reads
// the sync-store this file has replaced.
const ensureOfflineSeed = vi.fn(async () => {});
const setOfflineSeedDeclined = vi.fn(async (_declined: boolean) => {});
vi.mock("@/lib/emulator/seed", () => ({
  ensureOfflineSeed: () => ensureOfflineSeed(),
  setOfflineSeedDeclined: (declined: boolean) =>
    setOfflineSeedDeclined(declined),
}));

const IDLE: TunnelState = {
  active: false,
  url: null,
  webhookId: null,
  error: null,
  webhookError: null,
  reconnecting: false,
  reconnectAttempt: 0,
};

const startCloudflared = vi.fn(async () => "https://x.trycloudflare.com");
const stopCloudflared = vi.fn(() => {});
vi.mock("@/lib/tunnel", () => ({
  startCloudflared: () => startCloudflared(),
  stopCloudflared: () => stopCloudflared(),
  getTunnelState: () => IDLE,
  setTunnelWebhookId: vi.fn(),
  setTunnelWebhookError: vi.fn(),
}));

const stopPolling = vi.fn(() => {});
vi.mock("@/lib/poller", () => ({ stopPolling: () => stopPolling() }));

const registerTunnelWebhook = vi.fn(async () => null);
vi.mock("@/lib/tunnel-webhook", () => ({
  registerTunnelWebhook: () => registerTunnelWebhook(),
  unregisterTunnelWebhook: vi.fn(async () => true),
}));

const setMcpEnabled = vi.fn(async () => {});
vi.mock("@/lib/mcp/enabled", () => ({
  setMcpEnabled: () => setMcpEnabled(),
}));

/** Hosts that are NOT this machine, including one that only looks like it. */
const REMOTE_HOSTS = [
  "friendly-turtle-runs.trycloudflare.com",
  "localhost.evil.example.com",
  "10.0.0.4:2999",
];

const LOCAL = { host: "127.0.0.1:2999" };

beforeEach(() => {
  vi.clearAllMocks();
  requestHeaders = LOCAL;
});

describe("assertLocalRequest", () => {
  it("passes a loopback request, with or without a same-origin Origin", async () => {
    const { assertLocalRequest } = await import("@/app/actions/result");
    for (const host of ["127.0.0.1:2999", "localhost:2999", "[::1]:2999"]) {
      requestHeaders = { host };
      await expect(assertLocalRequest("x")).resolves.toBeUndefined();
    }
    requestHeaders = {
      host: "localhost:2999",
      origin: "http://localhost:2999",
    };
    await expect(assertLocalRequest("x")).resolves.toBeUndefined();
  });

  it("refuses a tunnelled request, and names the surface", async () => {
    const { assertLocalRequest } = await import("@/app/actions/result");
    requestHeaders = { host: at(REMOTE_HOSTS, 0) };
    await expect(assertLocalRequest("data reset")).rejects.toThrow(
      /data reset .*localhost/,
    );
  });

  it("refuses a loopback Host when a Cloudflare edge header is present", async () => {
    const { assertLocalRequest } = await import("@/app/actions/result");
    requestHeaders = { host: "localhost:2999", "cf-ray": "edge-ray" };
    await expect(assertLocalRequest("data reset")).rejects.toThrow(
      /data reset .*localhost/,
    );
  });

  it("refuses a request with no Host at all", async () => {
    const { assertLocalRequest } = await import("@/app/actions/result");
    requestHeaders = {};
    await expect(assertLocalRequest("x")).rejects.toThrow(/localhost/);
  });

  it("refuses a drive-by page's cross-origin request", async () => {
    const { assertLocalRequest } = await import("@/app/actions/result");
    requestHeaders = {
      host: "127.0.0.1:2999",
      origin: "https://evil.example.com",
    };
    await expect(assertLocalRequest("x")).rejects.toThrow(/cross-origin/);
  });
});

describe("resetAllData", () => {
  it("wipes the store, then reloads the samples, for this machine's own request", async () => {
    const { resetAllData } = await import("@/app/actions/reset");
    await expect(resetAllData()).resolves.toEqual({
      success: true,
      environment: "offline",
      seeded: true,
      backup: null,
      removedFiles: [],
    });
    expect(resetAllPayPalEmulatorData).toHaveBeenCalledTimes(1);
    // The reseed is part of the action, not of the next page load: a render
    // that lands on the emptied store answers from the pre-sync fallback,
    // which is how a wrong dashboard became a screenshot baseline (#274).
    expect(ensureOfflineSeed).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing for a request from off this machine", async () => {
    const { resetAllData } = await import("@/app/actions/reset");
    for (const host of REMOTE_HOSTS) {
      requestHeaders = { host };
      await expect(resetAllData()).rejects.toThrow(/localhost/);
    }
    expect(resetAllPayPalEmulatorData).not.toHaveBeenCalled();
    expect(ensureOfflineSeed).not.toHaveBeenCalled();
  });
});

describe("removeObservedPayment", () => {
  it("forgets an observation for this machine's own request", async () => {
    storedPayment = { id: "ORD-OBSERVED-1", source: "proxy" };
    const { removeObservedPayment } = await import("@/app/actions/reset");

    await expect(removeObservedPayment("ORD-OBSERVED-1")).resolves.toEqual({
      success: true,
    });
    expect(forgetObservedPayment).toHaveBeenCalledWith("ORD-OBSERVED-1");
  });

  it("deletes nothing for a request from off this machine", async () => {
    storedPayment = { id: "ORD-OBSERVED-1", source: "proxy" };
    const { removeObservedPayment } = await import("@/app/actions/reset");

    for (const host of REMOTE_HOSTS) {
      requestHeaders = { host };
      await expect(removeObservedPayment("ORD-OBSERVED-1")).rejects.toThrow(
        /localhost/,
      );
    }
    expect(forgetObservedPayment).not.toHaveBeenCalled();
  });

  it("refuses a row PayPal reported, and says what owns it", async () => {
    // The refusal the UI's hidden button is not: this is the branch that
    // runs when the id is posted directly.
    storedPayment = { id: "7WX12345", source: "reporting" };
    const { removeObservedPayment } = await import("@/app/actions/reset");

    const result = await removeObservedPayment("7WX12345");
    expect(result).toEqual({ success: false, error: expect.any(String) });
    expect(result.error).toMatch(/every sync replaces the reported set/);
    expect(forgetObservedPayment).not.toHaveBeenCalled();
  });

  it("refuses the emulator's own row, and names the reseed", async () => {
    storedPayment = { id: "ORD-EMU-1", source: "emulator" };
    const { removeObservedPayment } = await import("@/app/actions/reset");

    const result = await removeObservedPayment("ORD-EMU-1");
    expect(result.error).toMatch(/Reload the samples/);
    expect(forgetObservedPayment).not.toHaveBeenCalled();
  });

  it("refuses an id that is not a payment id, before any lookup", async () => {
    storedPayment = { id: "ORD-OBSERVED-1", source: "proxy" };
    const { removeObservedPayment } = await import("@/app/actions/reset");

    const result = await removeObservedPayment("../../etc/passwd");
    expect(result.error).toMatch(/not a payment id/);
    expect(forgetObservedPayment).not.toHaveBeenCalled();
  });

  it("reports a row that has already gone rather than a silent success", async () => {
    // The window between the lookup and the delete: a sync landed PayPal's
    // own record of this payment and took the observation with it.
    storedPayment = { id: "ORD-OBSERVED-1", source: "proxy" };
    forgetObservedPayment.mockResolvedValueOnce(false);
    const { removeObservedPayment } = await import("@/app/actions/reset");

    const result = await removeObservedPayment("ORD-OBSERVED-1");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Reload the page/);
  });

  it("reports a payment PayPal Emulator does not hold", async () => {
    storedPayment = null;
    const { removeObservedPayment } = await import("@/app/actions/reset");

    const result = await removeObservedPayment("ORD-GONE-9");
    expect(result.error).toMatch(/not in PayPal Emulator's store/);
    expect(forgetObservedPayment).not.toHaveBeenCalled();
  });
});

describe("startTunnel", () => {
  it("spawns cloudflared for this machine's own request", async () => {
    const { startTunnel } = await import("@/app/actions/tunnel");
    await expect(startTunnel()).resolves.toMatchObject({ active: false });
    expect(startCloudflared).toHaveBeenCalledTimes(1);
  });

  it("spawns nothing for a request from off this machine", async () => {
    const { startTunnel } = await import("@/app/actions/tunnel");
    for (const host of REMOTE_HOSTS) {
      requestHeaders = { host };
      await expect(startTunnel()).rejects.toThrow(/localhost/);
    }
    // Not even the poll-mode side effect: the gate is the first statement.
    expect(startCloudflared).not.toHaveBeenCalled();
    expect(stopPolling).not.toHaveBeenCalled();
  });
});

describe("stopTunnel", () => {
  it("kills cloudflared for this machine's own request", async () => {
    const { stopTunnel } = await import("@/app/actions/tunnel");
    await expect(stopTunnel()).resolves.toMatchObject({ active: false });
    expect(stopCloudflared).toHaveBeenCalledTimes(1);
  });

  it("kills nothing for a request from off this machine", async () => {
    const { stopTunnel } = await import("@/app/actions/tunnel");
    for (const host of REMOTE_HOSTS) {
      requestHeaders = { host };
      await expect(stopTunnel()).rejects.toThrow(/localhost/);
    }
    expect(stopCloudflared).not.toHaveBeenCalled();
  });
});

describe("toggleMcp", () => {
  it("flips the flag for this machine's own request", async () => {
    const { toggleMcp } = await import("@/app/actions/mcp");
    await expect(toggleMcp(true)).resolves.toBe(true);
    expect(setMcpEnabled).toHaveBeenCalledTimes(1);
  });

  it("refuses a tunnelled request", async () => {
    const { toggleMcp } = await import("@/app/actions/mcp");
    requestHeaders = { host: at(REMOTE_HOSTS, 0) };
    await expect(toggleMcp(true)).rejects.toThrow(/localhost/);
    expect(setMcpEnabled).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin request, which it did not check before", async () => {
    const { toggleMcp } = await import("@/app/actions/mcp");
    requestHeaders = {
      host: "127.0.0.1:2999",
      origin: "https://evil.example.com",
    };
    await expect(toggleMcp(true)).rejects.toThrow(/cross-origin/);
    expect(setMcpEnabled).not.toHaveBeenCalled();
  });
});
