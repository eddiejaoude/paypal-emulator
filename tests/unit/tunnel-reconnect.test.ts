/**
 * Auto-recovery tests for the Cloudflare tunnel manager (lib/tunnel.ts),
 * driven against a fake cloudflared process so every death/race is
 * controllable: unexpected exits respawn with backoff and re-register the
 * webhook; clean stops and superseded sessions never do; recovery gives up
 * loudly after the attempt cap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsModule from "node:fs";
import { at } from "../support/at";
import { tempDataDir } from "../support/temp-data-dir";

// The handover's skip rule asks state-store which profile is active
// (`handoverNeeded` → `activeProfileIdSync`), and that read goes through
// state.json in the data dir. Without a throwaway one this file read the
// developer's real credential file, so their live active profile answered
// "can this change affect the registration?" (#285). No profile is stored:
// every id here is fabricated, and the skip cases below mean "not the active
// one", which only holds if nothing outside the file is active.
tempDataDir("tunnel-reconnect", { environment: null, credentials: false });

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
    // A spy, so a test can read the origin each spawn was asked to dial.
    quick: vi.fn((_target: string) => {
      const t = new FakeTunnel();
      spawned.push(t);
      return t;
    }),
    existsSync: vi.fn(() => true),
    // The registration answer carries the profile whose app holds the
    // endpoint, so deliveries can be filed against that account.
    registerTunnelWebhook: vi.fn(async () => ({
      id: "WH-NEW",
      profileId: "test",
    })),
    // True: the delete went out and the entry is gone.
    unregisterTunnelWebhook: vi.fn(async () => true),
  };
});

vi.mock("cloudflared", () => ({
  Tunnel: { quick: hoisted.quick },
  bin: "/fake/cloudflared",
}));
// PARTIAL, and it has to be: `existsSync` is faked because the cloudflared
// binary is an opt-in download this file must be able to say is missing, but
// the rest of node:fs stays real. lib/tunnel now asks lib/state-store which
// profile is active (the handover's skip rule), and state-store's
// "move an unreadable state.json aside" path searches for a free
// `.corrupt-<stamp>` name with existsSync — against a stub that answers true
// for every path, that search never ends and the run dies on a heap limit
// rather than a failed assertion.
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof FsModule>()),
  existsSync: hoisted.existsSync,
}));
vi.mock("@/lib/tunnel-webhook", () => ({
  registerTunnelWebhook: hoisted.registerTunnelWebhook,
  unregisterTunnelWebhook: hoisted.unregisterTunnelWebhook,
}));
import {
  getRegisteredTunnelWebhook,
  getTunnelState,
  getTunnelTarget,
  setTunnelWebhookId,
  startCloudflared,
  stopCloudflared,
  withTunnelWebhookHandover,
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
  hoisted.unregisterTunnelWebhook.mockResolvedValue(true);
  hoisted.spawned.length = 0;
  // The receive route's testing seam. Left set (a developer's shell can
  // export it), `getRegisteredTunnelWebhook` would report an endpoint this
  // file never registered.
  delete process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID;
  // All manager state lives on globalThis — reset it for full isolation.
  delete (globalThis as { __paypalEmulatorTunnel?: unknown })
    .__paypalEmulatorTunnel;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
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

  // The header's "Forwarding to" line renders getTunnelTarget(), so it is
  // only true while that is the origin the process is spawned against (#1020).
  it("dials the target the header names, on PayPal Emulator's default port", async () => {
    await startActive();
    expect(getTunnelTarget()).toBe("http://127.0.0.1:2999");
    expect(hoisted.quick).toHaveBeenCalledTimes(1);
    expect(hoisted.quick).toHaveBeenCalledWith(getTunnelTarget());
  });

  // A PayPal Emulator started with `-p 4000`: Next writes the bound port to PORT, and
  // the tunnel has to publish that port rather than a 2999 nothing answers
  // on (#1037). Read when the tunnel starts, not when the module loaded.
  it("dials the port PayPal Emulator is bound to", async () => {
    vi.stubEnv("PORT", "4000");
    await startActive();
    expect(getTunnelTarget()).toBe("http://127.0.0.1:4000");
    expect(hoisted.quick).toHaveBeenCalledWith("http://127.0.0.1:4000");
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
    // The sentence is the whole answer now: the tunnel popover and the MCP
    // tunnel tools print `webhookError` verbatim, where each used to append
    // its own clause about deliveries not arriving (#431).
    expect(state.webhookError).toMatch(/No events will reach PayPal Emulator/);
    expect(state.webhookError).toMatch(/stop and start the tunnel/);
  });

  it("boundary: a refusal with nothing to quote still names a next step", async () => {
    // A non-Error rejection is the one shape there is no reason to quote, and
    // the sentence used to stop at "PayPal webhook re-registration failed".
    // Asserted whole, because a dangling "webhook: ." is exactly what a
    // half-applied cause clause looks like on screen.
    hoisted.registerTunnelWebhook.mockRejectedValueOnce("the socket vanished");
    const tunnel = await startActive();
    tunnel.emit("exit");

    await vi.advanceTimersByTimeAsync(1_000);
    at(hoisted.spawned, 1).emit("url", "https://two.trycloudflare.com");
    await flush();

    expect(getTunnelState().webhookError).toBe(
      "PayPal would not register this tunnel's webhook. No events will " +
        "reach PayPal Emulator until one is registered: stop and start the tunnel to " +
        "try again, and delete an unused endpoint on the Webhooks page " +
        "first if PayPal named the endpoint limit.",
    );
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
 * Handing the registration to another PayPal app — the wrapper every profile
 * activation runs through (app/actions/credentials.ts calls nothing else, so
 * no path can perform half of it).
 *
 * A webhook endpoint lives inside ONE app, so the delete has to go out under
 * the credentials that created it, before a removal takes them away.
 * Leaving it registered means PayPal keeps delivering to an endpoint the
 * developer has switched away from, it counts against that app's ten-webhook
 * cap with nothing able to remove it, and PayPal Emulator verifies those deliveries
 * with the new profile's token — a question PayPal can only refuse.
 */
describe("moving the registration to another app", () => {
  it("deletes the old registration and re-registers under the new app", async () => {
    await startActive();
    setTunnelWebhookId("WH-OLD", "profile-a");
    hoisted.registerTunnelWebhook.mockResolvedValueOnce({
      id: "WH-B",
      profileId: "profile-b",
    });

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

    expect(hoisted.unregisterTunnelWebhook).toHaveBeenCalledExactlyOnceWith(
      "WH-OLD",
    );
    expect(getTunnelState()).toMatchObject({
      webhookId: "WH-B",
      webhookError: null,
    });
    // The owner is what the receive route files deliveries by, and what
    // verification asks PayPal as.
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-B",
      profileId: "profile-b",
    });
  });

  it("keeps a registration PayPal refused to delete, with its routing", async () => {
    // No tunnel up, so nothing re-registers over it: this is the state the
    // failed delete leaves behind, on its own.
    setTunnelWebhookId("WH-STUCK", "profile-a");
    hoisted.unregisterTunnelWebhook.mockRejectedValueOnce(
      new Error("RESOURCE_NOT_FOUND"),
    );

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

    // The endpoint is still live at PayPal whatever PayPal Emulator managed to do.
    // Forgetting it made PayPal Emulator blind twice over: its deliveries were then
    // verified against whatever replaced it and filed against whatever was
    // active, and the record that this endpoint is PayPal Emulator's to remove was
    // gone from tunnel state.
    expect(getTunnelState().webhookId).toBe("WH-STUCK");
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-STUCK",
      profileId: "profile-a",
    });
    expect(getTunnelState().webhookError).toMatch(/RESOURCE_NOT_FOUND/);
    expect(getTunnelState().webhookError).toMatch(/WH-STUCK/);
  });

  it("registers no second endpoint while the first one is stuck", async () => {
    await startActive();
    setTunnelWebhookId("WH-STUCK", "profile-a");
    hoisted.unregisterTunnelWebhook.mockRejectedValueOnce(
      new Error("RESOURCE_NOT_FOUND"),
    );
    hoisted.registerTunnelWebhook.mockClear();

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

    // Creating WH-NEW in app B with WH-STUCK still live in app A would put
    // TWO endpoints on one tunnel URL and one (id, owner) slot to file their
    // deliveries by: A's deliveries would land in B's database file, unable
    // even to verify, which is the exact mixing this phase exists to prevent.
    // One live endpoint, still routed and verifiable for its owner, is the
    // recoverable state — and `registerTunnelWebhook` adopts that endpoint
    // again when the same tunnel URL comes back.
    expect(hoisted.registerTunnelWebhook).not.toHaveBeenCalled();
    expect(getTunnelState().webhookId).toBe("WH-STUCK");
    expect(getTunnelState().webhookError).toMatch(/WH-STUCK/);
    expect(getTunnelState().webhookError).toMatch(
      /did not register a second endpoint/,
    );
  });

  it("keeps the registration and its routing when the delete never went out", async () => {
    await startActive();
    setTunnelWebhookId("WH-A", "profile-a");
    // Offline before and after the change: `unregisterTunnelWebhook` sends
    // nothing and says so, because only the emulator would have answered.
    hoisted.unregisterTunnelWebhook.mockResolvedValue(false);
    hoisted.registerTunnelWebhook.mockClear();

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

    // WH-A is still live in A's app and still delivering to this tunnel.
    // Clearing it here let the claim register a second endpoint at the same
    // URL under B, and A's deliveries were then verified with B's id and
    // token.
    expect(hoisted.registerTunnelWebhook).not.toHaveBeenCalled();
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-A",
      profileId: "profile-a",
    });
    expect(getTunnelState().webhookError).toBeNull();
  });

  it("moves the registration when the activation itself brings PayPal Emulator online", async () => {
    await startActive();
    setTunnelWebhookId("WH-A", "profile-a");
    hoisted.registerTunnelWebhook.mockResolvedValueOnce({
      id: "WH-B",
      profileId: "profile-b",
    });
    // Offline when the handover starts; the change (saving a profile with
    // `activateAsDataSource`) is what flips the data source to real.
    let online = false;
    hoisted.unregisterTunnelWebhook.mockImplementation(async () => online);

    await withTunnelWebhookHandover({ activating: "profile-b" }, async () => {
      online = true;
    });

    // Released as A once online, then claimed under B. Kept as it was, the
    // developer sat online under B with A's endpoint still registered,
    // nothing in B's app and no error, so B's events never arrived.
    expect(hoisted.unregisterTunnelWebhook).toHaveBeenLastCalledWith("WH-A");
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-B",
      profileId: "profile-b",
    });
    expect(getTunnelState().webhookError).toBeNull();
  });

  it("boundary: never retries the delete for a removal, whose owner is gone after it", async () => {
    await startActive();
    setTunnelWebhookId("WH-A", "profile-a");
    hoisted.registerTunnelWebhook.mockClear();
    // Offline when the removal starts, so the release keeps the entry. After
    // `apply()` profile-a is no longer stored, and the answer modelled here
    // is the orphan branch of `unregisterTunnelWebhook`: the entry dropped
    // with no request. That holds whichever of its guards runs first, so the
    // handover cannot lean on their order.
    let removed = false;
    hoisted.unregisterTunnelWebhook.mockImplementation(async () => removed);

    await withTunnelWebhookHandover({ removing: "profile-a" }, async () => {
      removed = true;
    });

    // One attempt, before the change. A retry after it would forget an
    // endpoint still live in A's app and register a second one beside it.
    expect(hoisted.unregisterTunnelWebhook).toHaveBeenCalledTimes(1);
    expect(hoisted.registerTunnelWebhook).not.toHaveBeenCalled();
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-A",
      profileId: "profile-a",
    });
  });

  it("does nothing at all when the change cannot affect the registration", async () => {
    await startActive();
    setTunnelWebhookId("WH-A", "profile-a");
    hoisted.registerTunnelWebhook.mockClear();
    hoisted.unregisterTunnelWebhook.mockClear();

    // Deleting a profile that neither owns the endpoint nor is the active one
    // used to tear the registration down and build it again: a new webhook
    // id and a window in which PayPal delivers to an endpoint PayPal Emulator has
    // already forgotten, for a profile the tunnel never knew about.
    await withTunnelWebhookHandover(
      { removing: "profile-c" },
      async () => undefined,
    );

    expect(hoisted.unregisterTunnelWebhook).not.toHaveBeenCalled();
    expect(hoisted.registerTunnelWebhook).not.toHaveBeenCalled();
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-A",
      profileId: "profile-a",
    });
  });

  it("registers nothing when no tunnel is up", async () => {
    setTunnelWebhookId("WH-OLD", "profile-a");

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

    // The endpoint still has to go — it is live at PayPal whether or not a
    // tunnel is publishing a URL — but there is nothing to register at.
    expect(hoisted.unregisterTunnelWebhook).toHaveBeenCalledExactlyOnceWith(
      "WH-OLD",
    );
    expect(hoisted.registerTunnelWebhook).not.toHaveBeenCalled();
  });

  it("surfaces a refused re-registration instead of failing silently", async () => {
    await startActive();
    setTunnelWebhookId("WH-OLD", "profile-a");
    hoisted.registerTunnelWebhook.mockRejectedValueOnce(
      new Error("WEBHOOK_NUMBER_LIMIT_EXCEEDED"),
    );

    await withTunnelWebhookHandover(
      { activating: "profile-b" },
      async () => undefined,
    );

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
