/**
 * The tunnel's PayPal registration follows the profile PayPal Emulator authenticates
 * as (#274 phase 3), whichever action moved it.
 *
 * A webhook endpoint lives inside ONE PayPal app, and only that app's token
 * can delete it. So the teardown has to run while the old profile is still
 * active and the re-registration after the new one is — an ordering rule
 * whose breakage is silent, because the header still says the tunnel is up.
 *
 * `saveCredentialProfile` is the case that was missed: adding an app through
 * the form ACTIVATES it, but only the switch and the delete carried the
 * release/claim pair. Left behind, the endpoint stays registered under the
 * previous app, so PayPal keeps delivering to it while PayPal Emulator verifies those
 * deliveries with the NEW profile's token against a `webhook_id` that app
 * cannot see. Every delivery is then recorded unverified and never forwarded,
 * the new profile receives nothing at all, and deleting the old profile later
 * issues the endpoint delete under the wrong token — leaking an endpoint
 * against that app's ten-webhook cap with the only credentials that could
 * remove it gone.
 *
 * Real lib/tunnel, real actions: only the two PayPal seams
 * (`registerTunnelWebhook` / `unregisterTunnelWebhook`) and the cloudflared
 * binary are faked, so the ORDER, the skip rule and the routing all come from
 * the code under test. Each fake records which profile was active as it ran,
 * because "was the endpoint deletable at all?" is exactly that question.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";

tempDataDir("profile-tunnel-handover", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

const TUNNEL_URL = "https://handover.trycloudflare.com";

const hoisted = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  /** The fake cloudflared process: only the url event matters here. */
  class FakeTunnel {
    private listeners = new Map<string, Listener[]>();
    stop(): void {}
    on(event: string, fn: Listener): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
      return this;
    }
    once(event: string, fn: Listener): this {
      return this.on(event, fn);
    }
    emit(event: string, ...args: unknown[]): void {
      for (const fn of this.listeners.get(event) ?? []) fn(...args);
    }
  }

  const spawned: FakeTunnel[] = [];
  return {
    spawned,
    quick: () => {
      const t = new FakeTunnel();
      spawned.push(t);
      return t;
    },
    /** Every PayPal registration call, with the profile active as it ran. */
    calls: [] as {
      half: "release" | "claim";
      webhookId?: string;
      url?: string;
      activeProfileId: string | null;
    }[],
    /** The id each claim reports back, so routing can be asserted. */
    nextWebhookId: "WH-CLAIMED",
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Every credential action refuses a non-local caller, which needs a request
// context to read a host from.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
// `bin` has to exist on disk (startCloudflared refuses a missing binary) but
// is never executed: Tunnel.quick is the fake above.
vi.mock("cloudflared", () => ({
  Tunnel: { quick: hoisted.quick },
  bin: "/bin/sh",
}));
vi.mock("@/lib/tunnel-webhook", () => ({
  registerTunnelWebhook: async (url: string) => {
    const { activeProfileIdSync } = await import("@/lib/state-store");
    const activeProfileId = activeProfileIdSync();
    hoisted.calls.push({ half: "claim", url, activeProfileId });
    // PayPal registers the endpoint inside whichever app authenticated, so
    // the answer names that profile — that is what routes its deliveries.
    return { id: hoisted.nextWebhookId, profileId: activeProfileId };
  },
  unregisterTunnelWebhook: async (webhookId: string) => {
    const { activeProfileIdSync } = await import("@/lib/state-store");
    hoisted.calls.push({
      half: "release",
      webhookId,
      activeProfileId: activeProfileIdSync(),
    });
    return true;
  },
}));

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before these modules
// first read it. Belt and braces since #285: the dir is resolved per use.
const {
  getRegisteredTunnelWebhook,
  setTunnelWebhookId,
  startCloudflared,
  stopCloudflared,
} = await import("@/lib/tunnel");
const {
  removeCredentialProfile,
  saveCredentialProfile,
  switchCredentialProfile,
} = await import("@/app/actions/credentials");

const ADDED_PAIR = {
  clientId: "AeAddedThroughTheForm00000000000000000000eeee",
  secret: "EAddedThroughTheFormSecret00000000000000ffff",
};

/** Bring the tunnel up, registered under the profile that owns it now. */
async function tunnelUpUnder(profileId: string): Promise<void> {
  const start = startCloudflared();
  hoisted.spawned.at(-1)?.emit("url", TUNNEL_URL);
  await expect(start).resolves.toBe(TUNNEL_URL);
  setTunnelWebhookId("WH-OWNED-BY-FIRST", profileId);
  hoisted.calls.length = 0;
}

beforeEach(async () => {
  stopCloudflared();
  hoisted.spawned.length = 0;
  hoisted.calls.length = 0;
  hoisted.nextWebhookId = "WH-CLAIMED";
  const { ACTIVE_PROFILE_KEY, setConfig } = await import("@/lib/state-store");
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
  // Every pair is accepted: the exchange is not what is under test.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: "A21AA", expires_in: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
});

describe("adding a profile through the form", () => {
  it("moves the registration to the app it just activated", async () => {
    await tunnelUpUnder(TEST_PROFILE_ID);

    const result = await saveCredentialProfile({
      label: "Added from settings",
      ...ADDED_PAIR,
    });
    expect(result.success).toBe(true);
    const addedId = result.success ? result.profileId : null;
    expect(addedId).toBe("added-from-settings");

    // The delete was issued while the OLD app could still authorise it, and
    // the create once the NEW one was active. Either half on the wrong side
    // of the activation is a registration PayPal will not let PayPal Emulator remove.
    expect(hoisted.calls).toEqual([
      {
        half: "release",
        webhookId: "WH-OWNED-BY-FIRST",
        activeProfileId: TEST_PROFILE_ID,
      },
      { half: "claim", url: TUNNEL_URL, activeProfileId: addedId },
    ]);

    // And the routing follows: deliveries to the new endpoint are filed
    // against the profile whose app holds it.
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-CLAIMED",
      profileId: addedId,
    });
  });

  it("leaves the registration alone with no tunnel up", async () => {
    const result = await saveCredentialProfile({
      label: "No tunnel here",
      ...ADDED_PAIR,
    });

    expect(result.success).toBe(true);
    // Nothing to move: there is no endpoint and no URL to register at.
    expect(hoisted.calls).toEqual([]);
    expect(getRegisteredTunnelWebhook()).toBeNull();
  });
});

describe("switching and deleting", () => {
  it("moves the registration across a switch, in that order", async () => {
    await tunnelUpUnder(TEST_PROFILE_ID);

    await switchCredentialProfile(SECOND_PROFILE_ID);

    expect(hoisted.calls).toEqual([
      {
        half: "release",
        webhookId: "WH-OWNED-BY-FIRST",
        activeProfileId: TEST_PROFILE_ID,
      },
      { half: "claim", url: TUNNEL_URL, activeProfileId: SECOND_PROFILE_ID },
    ]);
  });

  it("does not touch the registration when the switch is refused", async () => {
    await tunnelUpUnder(TEST_PROFILE_ID);

    const result = await switchCredentialProfile("never-added");

    expect(result).toMatchObject({ success: false });
    // Nothing was activated, so there is nothing for the registration to
    // follow. Releasing and re-claiming for a change that did not happen
    // spends a fresh webhook id against the app's cap of ten and a second or
    // two in which PayPal delivers to an endpoint PayPal Emulator has just forgotten
    // — for a tab that merely posted an id a delete had already removed.
    expect(hoisted.calls).toEqual([]);
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-OWNED-BY-FIRST",
      profileId: TEST_PROFILE_ID,
    });
  });

  it("moves it when the profile that OWNS it is deleted", async () => {
    await tunnelUpUnder(TEST_PROFILE_ID);

    await removeCredentialProfile(TEST_PROFILE_ID);

    // The endpoint can only be deleted with the credentials about to be
    // forgotten, so this is the last moment it is possible at all.
    expect(hoisted.calls.map((c) => c.half)).toEqual(["release", "claim"]);
    expect(hoisted.calls[0]?.activeProfileId).toBe(TEST_PROFILE_ID);
    expect(hoisted.calls[1]?.activeProfileId).toBe(SECOND_PROFILE_ID);
  });

  it("leaves it in place when a profile that neither owns it nor is active goes", async () => {
    const added = await saveCredentialProfile({
      label: "Third app",
      ...ADDED_PAIR,
    });
    expect(added.success).toBe(true);
    await switchCredentialProfile(TEST_PROFILE_ID);
    await tunnelUpUnder(TEST_PROFILE_ID);

    await removeCredentialProfile("third-app");

    // Tearing down and re-creating the active app's endpoint for an unrelated
    // delete costs a new webhook id and a window in which PayPal delivers to
    // an endpoint PayPal Emulator has already forgotten. Nothing about this delete
    // touches the registration, so nothing is done to it.
    expect(hoisted.calls).toEqual([]);
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-OWNED-BY-FIRST",
      profileId: TEST_PROFILE_ID,
    });
  });
});
