/**
 * Auto-recovery tests for the Cloudflare tunnel manager (lib/tunnel.ts),
 * driven against a fake cloudflared process so every death/race is
 * controllable: unexpected exits respawn with backoff and re-register the
 * webhook; clean stops and superseded sessions never do; recovery gives up
 * loudly after the attempt cap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";

const hoisted = vi.hoisted(() => {
  type Listener = { fn: (...args: unknown[]) => void; once: boolean };

  class FakeTunnel {
    private listeners = new Map<string, Listener[]>();
    stopCalls = 0;

    on(event: string, fn: (...args: unknown[]) => void): this {
      this.add(event, fn, false);
      return this;
    }
    once(event: string, fn: (...args: unknown[]) => void): this {
      this.add(event, fn, true);
      return this;
    }
    private add(event: string, fn: Listener["fn"], once: boolean): void {
      const arr = this.listeners.get(event) ?? [];
      arr.push({ fn, once });
      this.listeners.set(event, arr);
    }
    emit(event: string, ...args: unknown[]): void {
      const arr = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        arr.filter((l) => !l.once),
      );
      for (const l of arr) l.fn(...args);
    }
    stop(): void {
      this.stopCalls++;
    }
  }

  const spawned: FakeTunnel[] = [];
  return {
    FakeTunnel,
    spawned,
    quick: () => {
      const t = new FakeTunnel();
      spawned.push(t);
      return t;
    },
    existsSync: vi.fn(() => true),
    // The registration answer carries the profile whose app holds the
    // endpoint, so deliveries can be filed against that account.
    registerTunnelWebhook: vi.fn(async () => ({
      id: "WH-NEW",
      profileId: "test",
    })),
    unregisterTunnelWebhook: vi.fn(async () => undefined),
  };
});

vi.mock("cloudflared", () => ({
  Tunnel: { quick: hoisted.quick },
  bin: "/fake/cloudflared",
}));
vi.mock("node:fs", () => ({ existsSync: hoisted.existsSync }));
vi.mock("@/lib/tunnel-webhook", () => ({
  registerTunnelWebhook: hoisted.registerTunnelWebhook,
  unregisterTunnelWebhook: hoisted.unregisterTunnelWebhook,
}));
import {
  claimTunnelWebhook,
  getRegisteredTunnelWebhook,
  getTunnelState,
  releaseTunnelWebhook,
  setTunnelWebhookId,
  startCloudflared,
  stopCloudflared,
} from "@/lib/tunnel";

/** Flush pending microtasks under fake timers. */
const flush = () => vi.advanceTimersByTimeAsync(0);

/** Start the tunnel and bring it fully up on the given URL. */
async function startActive(url = "https://one.trycloudflare.com") {
  const promise = startCloudflared();
  const tunnel = hoisted.spawned.at(-1)!;
  tunnel.emit("url", url);
  await expect(promise).resolves.toBe(url);
  return tunnel;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  hoisted.existsSync.mockReturnValue(true);
  hoisted.registerTunnelWebhook.mockResolvedValue({
    id: "WH-NEW",
    profileId: "test",
  });
  hoisted.spawned.length = 0;
  // The receive route's testing seam. Left set (a developer's shell can
  // export it), `getRegisteredTunnelWebhook` would report an endpoint this
  // file never registered.
  delete process.env.STUDIO_TUNNEL_WEBHOOK_ID;
  // All manager state lives on globalThis — reset it for full isolation.
  delete (globalThis as { __studioTunnel?: unknown }).__studioTunnel;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("startup", () => {
  it("start → url resolves into an active, non-reconnecting state", async () => {
    await startActive();
    expect(getTunnelState()).toMatchObject({
      active: true,
      url: "https://one.trycloudflare.com",
      reconnecting: false,
      reconnectAttempt: 0,
      error: null,
    });
  });

  it("refuses to start when the binary is not installed", async () => {
    hoisted.existsSync.mockReturnValue(false);
    await expect(startCloudflared()).rejects.toThrow(/tunnel:install/);
    expect(getTunnelState().error).toMatch(/tunnel:install/);
    expect(hoisted.spawned).toHaveLength(0);
  });

  it("startup timeout stops the process and errors the state", async () => {
    const promise = startCloudflared();
    promise.catch(() => undefined); // asserted below; avoid unhandled warning
    const tunnel = hoisted.spawned.at(-1)!;
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(promise).rejects.toThrow(/timed out/);
    expect(tunnel.stopCalls).toBe(1);
    expect(getTunnelState()).toMatchObject({ active: false });
    expect(getTunnelState().error).toMatch(/timed out/);
  });
});

describe("auto-recovery", () => {
  it("an unexpected exit flips to reconnecting and drops the dead webhook id", async () => {
    const tunnel = await startActive();
    setTunnelWebhookId("WH-OLD", "test");

    tunnel.emit("exit");

    expect(getTunnelState()).toMatchObject({
      active: false,
      reconnecting: true,
      reconnectAttempt: 1,
      webhookId: null, // the old registration points at a dead URL
      error: null,
    });
  });

  it("respawns after backoff and re-registers the webhook on the new URL", async () => {
    const tunnel = await startActive();
    setTunnelWebhookId("WH-OLD", "test");
    tunnel.emit("exit");

    // First attempt fires after 1s
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.spawned).toHaveLength(2);

    at(hoisted.spawned, 1).emit("url", "https://two.trycloudflare.com");
    await flush();

    expect(getTunnelState()).toMatchObject({
      active: true,
      url: "https://two.trycloudflare.com",
      reconnecting: false,
      reconnectAttempt: 0,
      webhookId: "WH-NEW",
      webhookError: null,
    });
    expect(hoisted.registerTunnelWebhook).toHaveBeenCalledExactlyOnceWith(
      "https://two.trycloudflare.com",
    );
  });

  it("a failed re-registration keeps the tunnel up and surfaces webhookError", async () => {
    hoisted.registerTunnelWebhook.mockRejectedValueOnce(
      new Error("WEBHOOK_NUMBER_LIMIT_EXCEEDED"),
    );
    const tunnel = await startActive();
    tunnel.emit("exit");

    await vi.advanceTimersByTimeAsync(1_000);
    at(hoisted.spawned, 1).emit("url", "https://two.trycloudflare.com");
    await flush();

    const state = getTunnelState();
    expect(state.active).toBe(true);
    expect(state.webhookId).toBeNull();
    expect(state.webhookError).toMatch(/WEBHOOK_NUMBER_LIMIT_EXCEEDED/);
  });

  it("a spawn that dies during startup schedules exactly one longer retry", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit"); // attempt 1 scheduled (1s)

    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.spawned).toHaveLength(2);
    at(hoisted.spawned, 1).emit("exit"); // dies before producing a URL
    await flush();

    expect(getTunnelState()).toMatchObject({
      reconnecting: true,
      reconnectAttempt: 2,
    });

    // Attempt 2 fires only after ITS 2s delay — and only once (the startup
    // death must not double-schedule via the exit listener).
    await vi.advanceTimersByTimeAsync(1_999);
    expect(hoisted.spawned).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(hoisted.spawned).toHaveLength(3);
  });

  it("gives up loudly after 8 consecutive failures", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit");

    for (let attempt = 1; attempt <= 8; attempt++) {
      const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000);
      await vi.advanceTimersByTimeAsync(delay);
      expect(hoisted.spawned).toHaveLength(1 + attempt);
      hoisted.spawned.at(-1)!.emit("exit"); // every respawn dies on startup
      await flush();
    }

    const state = getTunnelState();
    expect(state.reconnecting).toBe(false);
    expect(state.active).toBe(false);
    expect(state.error).toMatch(/could not be re-established after 8 attempts/);

    // ...and stays given-up: no further spawns however long we wait.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(9);
  });
});

/**
 * Handing the registration to another PayPal app — the credential switch's
 * two halves (app/actions/credentials.ts calls them either side of the
 * activation, and that ordering is asserted there).
 *
 * A webhook endpoint lives inside ONE app, so the delete has to go out under
 * the credentials that created it. Leaving it registered means PayPal keeps
 * delivering to it against an app the developer has switched away from, and
 * it counts against that app's ten-webhook cap with nothing able to remove
 * it.
 */
describe("moving the registration to another app", () => {
  it("deletes the old registration and forgets it, reporting the live URL", async () => {
    await startActive();
    setTunnelWebhookId("WH-OLD", "profile-a");

    const url = await releaseTunnelWebhook();

    expect(url).toBe("https://one.trycloudflare.com");
    expect(hoisted.unregisterTunnelWebhook).toHaveBeenCalledExactlyOnceWith(
      "WH-OLD",
    );
    // Forgotten, not merely deleted at PayPal: a delivery arriving now has
    // no owner to be filed against, which is the honest state between the
    // two halves.
    expect(getTunnelState().webhookId).toBeNull();
    expect(getRegisteredTunnelWebhook()).toBeNull();
  });

  it("re-registers under the new app and records it as the owner", async () => {
    await startActive();
    setTunnelWebhookId("WH-OLD", "profile-a");
    await releaseTunnelWebhook();

    hoisted.registerTunnelWebhook.mockResolvedValueOnce({
      id: "WH-B",
      profileId: "profile-b",
    });
    await claimTunnelWebhook("https://one.trycloudflare.com");

    expect(getTunnelState()).toMatchObject({
      webhookId: "WH-B",
      webhookError: null,
    });
    // The owner is what the receive route files deliveries by.
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-B",
      profileId: "profile-b",
    });
  });

  it("reports nothing to re-register when no tunnel is up", async () => {
    expect(await releaseTunnelWebhook()).toBeNull();
    expect(hoisted.unregisterTunnelWebhook).not.toHaveBeenCalled();
  });

  it("surfaces a refused re-registration instead of failing silently", async () => {
    await startActive();
    hoisted.registerTunnelWebhook.mockRejectedValueOnce(
      new Error("WEBHOOK_NUMBER_LIMIT_EXCEEDED"),
    );

    await claimTunnelWebhook("https://one.trycloudflare.com");

    expect(getTunnelState().webhookId).toBeNull();
    expect(getTunnelState().webhookError).toMatch(
      /WEBHOOK_NUMBER_LIMIT_EXCEEDED/,
    );
  });
});

describe("races and clean stops", () => {
  it("a clean stop never triggers recovery, even when exit arrives late", async () => {
    const tunnel = await startActive();
    stopCloudflared();
    expect(tunnel.stopCalls).toBe(1);

    tunnel.emit("exit"); // the stopped process's exit event

    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(1);
    expect(getTunnelState()).toMatchObject({
      active: false,
      reconnecting: false,
      error: null,
    });
  });

  it("stop during backoff cancels the pending respawn", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit");
    expect(getTunnelState().reconnecting).toBe(true);

    stopCloudflared();
    expect(getTunnelState()).toMatchObject({
      reconnecting: false,
      reconnectAttempt: 0,
      error: null,
    });

    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(1); // no respawn ever happened
  });

  it("stop while a recovery spawn is in flight kills that process", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit");
    await vi.advanceTimersByTimeAsync(1_000); // attempt 1 spawns
    const respawn = at(hoisted.spawned, 1);

    stopCloudflared(); // user stops before the respawn produced a URL
    respawn.emit("url", "https://late.trycloudflare.com");
    await flush();

    expect(respawn.stopCalls).toBeGreaterThan(0);
    expect(getTunnelState()).toMatchObject({ active: false, url: null });
  });

  it("a manual start during backoff supersedes the auto-recovery", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit");
    expect(getTunnelState().reconnecting).toBe(true);

    const promise = startCloudflared(); // user clicks instead of waiting
    const fresh = hoisted.spawned.at(-1)!;
    fresh.emit("url", "https://fresh.trycloudflare.com");
    await expect(promise).resolves.toBe("https://fresh.trycloudflare.com");

    expect(getTunnelState()).toMatchObject({
      active: true,
      url: "https://fresh.trycloudflare.com",
      reconnecting: false,
    });

    // The cancelled auto-attempt never fires a third spawn.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(2);
  });

  it("an old session's late exit event can't clobber the current session", async () => {
    const first = await startActive();
    stopCloudflared();
    const promise = startCloudflared();
    const second = hoisted.spawned.at(-1)!;
    second.emit("url", "https://second.trycloudflare.com");
    await promise;

    first.emit("exit"); // stale corpse from the previous session

    expect(getTunnelState()).toMatchObject({
      active: true,
      url: "https://second.trycloudflare.com",
      reconnecting: false,
    });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(2);
  });

  it("recovery of a superseded session is abandoned silently", async () => {
    const tunnel = await startActive();
    tunnel.emit("exit"); // recovery scheduled for generation 1
    stopCloudflared(); // generation bump — recovery must be dead
    const promise = startCloudflared();
    const fresh = hoisted.spawned.at(-1)!;
    fresh.emit("url", "https://fresh.trycloudflare.com");
    await promise;

    // Old recovery timer was cancelled; nothing else ever spawns.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.spawned).toHaveLength(2);
    expect(getTunnelState()).toMatchObject({
      active: true,
      url: "https://fresh.trycloudflare.com",
    });
  });
});
