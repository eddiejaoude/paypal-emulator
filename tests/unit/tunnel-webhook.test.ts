/**
 * `lib/tunnel-webhook` — which PayPal webhook endpoints PayPal Emulator may delete,
 * and what it does with the one already pointing at the current tunnel
 * (#288).
 *
 * This module had no test of its own: three files mock it away
 * (`tunnel-reconnect`, `profile-tunnel-handover`, `destructive-action-gate`)
 * and the e2e suite runs no Quick Tunnel, so 30 of its 37 lines were dark
 * while it decided deletions against a real PayPal account. The rules it
 * enforces are the kind that cost somebody else's work when they go wrong:
 *
 *   • a `*.trycloudflare.com` URL is NOT proof of ownership. A teammate's
 *     PayPal Emulator, or any other tunnel tool, may have registered it against the
 *     same PayPal app, and deleting it breaks them with no message anywhere.
 *   • an owned id belonging to ANOTHER profile is legitimately absent from
 *     this app's endpoint list, so judging it against that list drops the
 *     only record that it is PayPal Emulator's to clean up, and leaks it against the
 *     other app's ten-webhook cap for good.
 *   • an endpoint already at the current URL is adopted, not duplicated:
 *     PayPal refuses a second endpoint for the same URL, so after a delete
 *     that failed, re-registering could not succeed at all.
 *
 * `fetch` and `lib/env` are the seams (the same pair paypal-api-mutators.ts
 * uses); the ownership list is the real state store on a throwaway data dir,
 * because which entries survive a sweep IS the contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  hangUntilAborted,
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";
import {
  clearStoredProfiles,
  setStoredProfiles,
  testProfile,
} from "../support/credential-profiles";

tempDataDir("tunnel-webhook", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
  offline: false,
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  getSandboxApiBase: () => env.API_BASE,
  isOffline: async () => env.offline,
}));

// Deferred so tempDataDir() has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory before the store modules first read it (lib/paypal-http imports
// lib/state-store too).
const { registerTunnelWebhook, unregisterTunnelWebhook, WEBHOOK_PATH } =
  await import("@/lib/tunnel-webhook");
const {
  ACTIVE_PROFILE_KEY,
  addOwnedTunnelWebhook,
  addPendingTunnelWebhook,
  getOwnedTunnelWebhooks,
  getPendingTunnelWebhooks,
  PENDING_TUNNEL_WEBHOOK_LIMIT,
  removeOwnedTunnelWebhook,
  removePendingTunnelWebhook,
  setConfig,
} = await import("@/lib/state-store");
const { TRACKED_EVENT_TYPES } = await import("@/lib/webhook-subscriptions");
const { PayPalApiError } = await import("@/lib/paypal-http");

/** The tunnel PayPal Emulator is registering for. */
const TUNNEL = "https://calm-owl-1234.trycloudflare.com";

/** A PayPal webhook as GET /v1/notifications/webhooks lists it. */
interface ListedWebhook {
  id: string;
  url: string;
  event_types: { name: string }[];
}

function endpoint(id: string, url: string): ListedWebhook {
  return { id, url, event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }] };
}

let calls: RecordedCall[] = [];

/**
 * PayPal, reduced to the four routes this module drives: the token exchange,
 * the endpoint list, the create, and the delete. `webhooks` is what the
 * account currently holds; `onCreate` and `onDelete` decide how the create
 * and a delete are answered, which are the refusal and retry paths' whole
 * input.
 */
function stubPayPal(
  webhooks: ListedWebhook[],
  {
    onCreate = (sent) =>
      json(201, { id: "WH-NEW", url: sent.url, event_types: [] }),
    onDelete = () => new Response(null, { status: 204 }),
  }: {
    onCreate?: (sent: { url: string }) => Response | Promise<Response>;
    onDelete?: (id: string) => Response;
  } = {},
): void {
  calls = recordFetch(
    (call) => {
      if (call.path.startsWith("/v1/oauth2/token")) {
        // expires_in 0 so no token is cached between tests: a cached one would
        // let a test pass without the credentials it claims to use.
        return json(200, { access_token: "A21AA-token", expires_in: 0 });
      }
      if (call.path === "/v1/notifications/webhooks") {
        if (call.method === "POST") {
          return onCreate(JSON.parse(call.body ?? "{}") as { url: string });
        }
        return json(200, { webhooks });
      }
      const deleted = /^\/v1\/notifications\/webhooks\/(.+)$/.exec(call.path);
      if (deleted && call.method === "DELETE")
        return onDelete(deleted[1] ?? "");
      throw new Error(`no stubbed answer for ${call.method} ${call.path}`);
    },
    { base: env.API_BASE },
  );
}

/** The ids of every DELETE the run sent, in order. */
function deleted(): string[] {
  return calls
    .filter((call) => call.method === "DELETE")
    .map((call) => call.path.replace("/v1/notifications/webhooks/", ""));
}

/** The ids PayPal Emulator still claims to own, sorted for comparison. */
async function ownedIds(): Promise<string[]> {
  return (await getOwnedTunnelWebhooks()).map((entry) => entry.id).sort();
}

beforeEach(async () => {
  env.offline = false;
  calls = [];
  // Both profiles back, the first one active: two tests below leave PayPal Emulator
  // with nothing to authenticate as, and the state file outlives them.
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
  // Through the store's own API rather than its config key: what "owned"
  // means is this module's business, not this file's.
  for (const entry of await getOwnedTunnelWebhooks()) {
    await removeOwnedTunnelWebhook(entry.id);
  }
  for (const entry of await getPendingTunnelWebhooks()) {
    await removePendingTunnelWebhook(entry);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registerTunnelWebhook", () => {
  it("registers the tunnel's callback for PayPal Emulator's tracked events", async () => {
    stubPayPal([]);

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-NEW", profileId: TEST_PROFILE_ID });
    const created = calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/webhooks"),
    );
    const body = JSON.parse(created?.body ?? "{}") as {
      url: string;
      event_types: { name: string }[];
    };
    // The path matters: PayPal delivers to exactly this URL, and the receiver
    // is mounted at WEBHOOK_PATH.
    expect(body.url).toBe(`${TUNNEL}${WEBHOOK_PATH}`);
    // The shared list, not the catch-all `*`. `*` is accepted by PayPal and
    // read by nothing else in PayPal Emulator, so the health check compared its
    // critical types against the literal list and reported the tunnel
    // endpoint as missing events it was in fact receiving.
    expect(body.event_types.map((e) => e.name)).toEqual([
      ...TRACKED_EVENT_TYPES,
    ]);
    // Ownership is what licenses the next session to delete it.
    expect(await getOwnedTunnelWebhooks()).toEqual([
      { id: "WH-NEW", profileId: TEST_PROFILE_ID },
    ]);
  });

  it("refuses to register when there is no stored profile", async () => {
    // No profile is no credentials, so there is nothing to register UNDER.
    stubPayPal([]);
    await clearStoredProfiles();

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toBeNull();
    // Not one request: a refusal that still exchanged a token would be
    // asking PayPal who it is with credentials it does not have.
    expect(calls).toEqual([]);
  });

  it("refuses to register in offline mode", async () => {
    // The emulator has no account to register against. Kept separate from
    // the credential case because the reason a developer has to act on is
    // different.
    stubPayPal([]);
    env.offline = true;

    expect(await registerTunnelWebhook(TUNNEL)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("throws when PayPal refuses the registration", async () => {
    // The caller decides what a failed registration means for the tunnel;
    // swallowing it here would start a tunnel nothing is delivered to and
    // report it as healthy.
    calls = recordFetch(
      (call) =>
        call.path.startsWith("/v1/oauth2/token")
          ? json(200, { access_token: "A21AA-token", expires_in: 0 })
          : json(400, { name: "WEBHOOK_URL_ALREADY_EXISTS" }),
      { base: env.API_BASE },
    );

    await expect(registerTunnelWebhook(TUNNEL)).rejects.toThrow();
    expect(await ownedIds()).toEqual([]);
  });
});

describe("the sweep before a registration", () => {
  it("deletes an owned endpoint left at a dead tunnel URL", async () => {
    // Quick Tunnel URLs are ephemeral and PayPal caps webhooks at 10 per
    // app, so yesterday's endpoint is what eventually makes every new
    // registration fail.
    await addOwnedTunnelWebhook("WH-OLD", TEST_PROFILE_ID);
    stubPayPal([
      endpoint(
        "WH-OLD",
        "https://dead-owl-0001.trycloudflare.com/api/webhooks/paypal",
      ),
    ]);

    await registerTunnelWebhook(TUNNEL);

    expect(deleted()).toEqual(["WH-OLD"]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
  });

  it("leaves an endpoint PayPal Emulator does not own alone, tunnel URL or not", async () => {
    // The rule that keeps a teammate's tunnel working. Both shapes are here
    // because the tempting heuristic is the URL: one is another
    // trycloudflare endpoint, one is somebody's real service.
    //
    // One entry IS owned, and it has to be: with nothing owned the sweep
    // returns at `owned.length === 0` before it ever fetches the endpoint
    // list, so the case passed against an implementation that deletes every
    // trycloudflare URL it can see (found in review of #288). The owned
    // stale one is the control: the sweep is running, it deleted that, and
    // it left the other two.
    await addOwnedTunnelWebhook("WH-OLD", TEST_PROFILE_ID);
    stubPayPal([
      endpoint(
        "WH-OLD",
        "https://dead-owl-0001.trycloudflare.com/api/webhooks/paypal",
      ),
      endpoint(
        "WH-THEIRS",
        "https://other-fox-9999.trycloudflare.com/api/webhooks/paypal",
      ),
      endpoint("WH-PROD", "https://api.example.com/paypal"),
    ]);

    await registerTunnelWebhook(TUNNEL);

    expect(deleted()).toEqual(["WH-OLD"]);
    // And the two it left are not adopted as bookkeeping either: PayPal Emulator
    // claims only what it registered.
    expect(await ownedIds()).toEqual(["WH-NEW"]);
  });

  it("keeps an owned entry that belongs to another profile", async () => {
    // The endpoint lives inside the OTHER PayPal app, so this app's token
    // cannot see it. Absent from this list is not evidence of anything, and
    // dropping the entry leaks the endpoint against that app's cap forever.
    await addOwnedTunnelWebhook("WH-OTHER-APP", SECOND_PROFILE_ID);
    stubPayPal([]);

    await registerTunnelWebhook(TUNNEL);

    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-NEW", "WH-OTHER-APP"]);
  });

  it("drops an owned id PayPal no longer knows about", async () => {
    // Stale bookkeeping: deleted from the PayPal dashboard, or expired with
    // the app. Keeping it means retrying a delete forever.
    await addOwnedTunnelWebhook("WH-GONE", TEST_PROFILE_ID);
    stubPayPal([]);

    await registerTunnelWebhook(TUNNEL);

    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
  });

  it("keeps ownership of an endpoint it failed to delete", async () => {
    // The retry semantics: PayPal refused the delete, so the endpoint is
    // still live and still PayPal Emulator's problem. Dropping the entry here is how
    // a live endpoint becomes unrecognised — it keeps answering deliveries
    // nobody claims.
    await addOwnedTunnelWebhook("WH-STUCK", TEST_PROFILE_ID);
    stubPayPal(
      [
        endpoint(
          "WH-STUCK",
          "https://dead-owl-0001.trycloudflare.com/api/webhooks/paypal",
        ),
      ],
      { onDelete: () => json(422, { name: "WEBHOOK_DELETE_FAILED" }) },
    );

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-NEW", profileId: TEST_PROFILE_ID });
    expect(await ownedIds()).toEqual(["WH-NEW", "WH-STUCK"]);
  });
});

describe("adoption instead of a duplicate", () => {
  it("reuses an owned endpoint already pointing at this tunnel", async () => {
    // The failed-release retry path: the tunnel URL has not changed, only
    // the profile has, so switching back to the app that still holds the
    // endpoint has to re-adopt it. Creating a second endpoint for the same
    // URL is what PayPal refuses, which used to leave re-registration
    // impossible until the tunnel restarted.
    await addOwnedTunnelWebhook("WH-HELD", TEST_PROFILE_ID);
    stubPayPal([endpoint("WH-HELD", `${TUNNEL}${WEBHOOK_PATH}`)]);

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-HELD", profileId: TEST_PROFILE_ID });
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.path.endsWith("/webhooks"),
      ),
    ).toEqual([]);
    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-HELD"]);
  });

  it("adopts the current URL while still sweeping the dead ones", async () => {
    // Both branches in one run, because the loop has to do both: the
    // same-URL endpoint is adopted and the stale sibling is deleted.
    await addOwnedTunnelWebhook("WH-HELD", TEST_PROFILE_ID);
    await addOwnedTunnelWebhook("WH-OLD", TEST_PROFILE_ID);
    stubPayPal([
      endpoint(
        "WH-OLD",
        "https://dead-owl-0001.trycloudflare.com/api/webhooks/paypal",
      ),
      endpoint("WH-HELD", `${TUNNEL}${WEBHOOK_PATH}`),
    ]);

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered?.id).toBe("WH-HELD");
    expect(deleted()).toEqual(["WH-OLD"]);
    expect(await ownedIds()).toEqual(["WH-HELD"]);
  });

  it("records the adopter on an entry that had no owner", async () => {
    // An entry from before per-profile ownership, adopted by the second app.
    // Its token listing the endpoint is proof that app holds it, so the
    // persisted owner has to say so: a later delete reads the owner from
    // this list, and a null one goes out as whichever profile is active.
    await setConfig(ACTIVE_PROFILE_KEY, SECOND_PROFILE_ID);
    await addOwnedTunnelWebhook("WH-HELD", null);
    stubPayPal([endpoint("WH-HELD", `${TUNNEL}${WEBHOOK_PATH}`)]);

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-HELD", profileId: SECOND_PROFILE_ID });
    expect(await getOwnedTunnelWebhooks()).toEqual([
      { id: "WH-HELD", profileId: SECOND_PROFILE_ID },
    ]);
  });

  it("registers anyway when the sweep itself fails", async () => {
    // A sweep is housekeeping; a tunnel with no endpoint receives nothing.
    // So a listing that errors must not take the registration down with it.
    await addOwnedTunnelWebhook("WH-OLD", TEST_PROFILE_ID);
    calls = recordFetch(
      (call) => {
        if (call.path.startsWith("/v1/oauth2/token")) {
          return json(200, { access_token: "A21AA-token", expires_in: 0 });
        }
        if (call.method === "POST") {
          return json(201, { id: "WH-NEW", url: TUNNEL, event_types: [] });
        }
        return json(503, { name: "INTERNAL_SERVICE_ERROR" });
      },
      { base: env.API_BASE },
    );

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-NEW", profileId: TEST_PROFILE_ID });
    // The un-swept entry is still owned, so the next start tries again.
    expect(await ownedIds()).toEqual(["WH-NEW", "WH-OLD"]);
  });
});

/**
 * A create PayPal Emulator cannot confirm (#860). Webhooks v1 declares no
 * PayPal-Request-Id, so the create is sent once; when its answer leaves open
 * whether PayPal registered the endpoint, the only way to find out is to look.
 * An endpoint found at EXACTLY the tunnel's callback is traffic PayPal Emulator
 * already receives, so adopting it is safe where adopting any other
 * trycloudflare URL is not.
 */
describe("a create whose outcome is not a clean answer", () => {
  const CALLBACK = `${TUNNEL}${WEBHOOK_PATH}`;

  /** The POSTs to the create route the run sent. */
  function creates(): RecordedCall[] {
    return calls.filter(
      (call) =>
        call.method === "POST" && call.path === "/v1/notifications/webhooks",
    );
  }

  /** The endpoint lists the run asked for. */
  function listings(): RecordedCall[] {
    return calls.filter(
      (call) =>
        call.method === "GET" && call.path === "/v1/notifications/webhooks",
    );
  }

  // Deliberately not the name the issue guesses PayPal uses for a duplicate
  // URL: that name is unconfirmed, so the adoption must not hang on it.
  const refused = () =>
    json(400, {
      name: "INVALID_REQUEST",
      message: "Request is not well-formed",
    });

  it.each([
    { answer: "a 400 refusal", onCreate: refused },
    {
      // The duplicate refusal's status is as unmeasured as its name: PayPal's
      // schema lists WEBHOOK_URL_ALREADY_EXISTS with no status attached.
      answer: "a 422 refusal",
      onCreate: () => json(422, { name: "UNPROCESSABLE_ENTITY" }),
    },
    {
      answer: "a 503",
      onCreate: () => json(503, { name: "SERVICE_UNAVAILABLE" }),
    },
    {
      answer: "a network failure",
      onCreate: () => Promise.reject(new TypeError("fetch failed")),
    },
    {
      // PayPal accepted the create and only the id is missing, so this is the
      // likeliest of all to have registered an endpoint.
      answer: "a 201 with no id",
      onCreate: (sent: { url: string }) =>
        json(201, { url: sent.url, event_types: [] }),
    },
  ])(
    "adopts the endpoint at the exact tunnel URL after $answer",
    async ({ onCreate }) => {
      stubPayPal([endpoint("WH-ORPHAN", CALLBACK)], { onCreate });

      const registered = await registerTunnelWebhook(TUNNEL);

      expect(registered).toEqual({
        id: "WH-ORPHAN",
        profileId: TEST_PROFILE_ID,
      });
      // Owned under the profile whose token listed it, so the next sweep and
      // a stop can delete it as the app that holds it.
      expect(await getOwnedTunnelWebhooks()).toEqual([
        { id: "WH-ORPHAN", profileId: TEST_PROFILE_ID },
      ]);
      // Sent once: a second create is what PayPal refuses, or registers twice.
      expect(creates()).toHaveLength(1);
      // The outcome is known, so nothing is left for the next start to find.
      expect(await getPendingTunnelWebhooks()).toEqual([]);
    },
  );

  it("adopts the endpoint a create that timed out registered", async () => {
    // The case the issue is named for: PayPal registered the endpoint and
    // the answer never arrived. Without the lookup the endpoint holds one of
    // the app's ten slots, owned by nobody, until somebody deletes it by hand.
    vi.useFakeTimers();
    try {
      stubPayPal([endpoint("WH-ORPHAN", CALLBACK)], {
        onCreate: () => {
          const signal = creates().at(-1)?.signal;
          if (!signal) throw new Error("the create carried no abort signal");
          return hangUntilAborted(signal, () => undefined);
        },
      });

      const pending = registerTunnelWebhook(TUNNEL);
      await vi.advanceTimersByTimeAsync(120_000);
      const registered = await pending;

      expect(registered).toEqual({
        id: "WH-ORPHAN",
        profileId: TEST_PROFILE_ID,
      });
      expect(creates()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { where: "nothing registered at all", webhooks: [] },
    {
      where: "a different tunnel's endpoint",
      webhooks: [
        endpoint(
          "WH-THEIRS",
          "https://other-fox-9999.trycloudflare.com/api/webhooks/paypal",
        ),
      ],
    },
    {
      where: "this tunnel host on another path",
      webhooks: [endpoint("WH-PATH", `${TUNNEL}/api/webhooks/other`)],
    },
    {
      where: "a host that merely starts with this tunnel's",
      webhooks: [
        endpoint(
          "WH-LOOKALIKE",
          "https://calm-owl-1234.trycloudflare.com.evil.example/api/webhooks/paypal",
        ),
      ],
    },
  ])(
    "reports the 400 and adopts nothing when the account holds $where",
    async ({ webhooks }) => {
      stubPayPal(webhooks, { onCreate: refused });

      const failure = await registerTunnelWebhook(TUNNEL).catch(
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status: 400 });
      expect(await ownedIds()).toEqual([]);
      expect(deleted()).toEqual([]);
    },
  );

  it("reports the create's refusal when the lookup fails too", async () => {
    // The lookup is a second question. Its failure says nothing about the
    // registration, so the error the developer sees is still the create's.
    calls = recordFetch(
      (call) => {
        if (call.path.startsWith("/v1/oauth2/token")) {
          return json(200, { access_token: "A21AA-token", expires_in: 0 });
        }
        return call.method === "POST"
          ? refused()
          : json(500, { name: "INTERNAL_SERVICE_ERROR" });
      },
      { base: env.API_BASE },
    );

    vi.useFakeTimers();
    try {
      const pending = registerTunnelWebhook(TUNNEL).catch(
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const failure = await pending;

      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status: 400 });
      expect(listings().length).toBeGreaterThan(0);
      expect(await ownedIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { status: 401, name: "AUTHENTICATION_FAILURE" },
    { status: 403, name: "NOT_AUTHORIZED" },
    { status: 429, name: "RATE_LIMIT_REACHED" },
  ])(
    "does not look for an endpoint after a $status, which registered nothing",
    async ({ status, name }) => {
      // An exact match is listed, and still not adopted: these answers say
      // PayPal did not act on the create, so an endpoint at this URL is not
      // one this registration made, and the refusal is the developer's to see.
      stubPayPal([endpoint("WH-ORPHAN", CALLBACK)], {
        onCreate: () => json(status, { name }),
      });

      const failure = await registerTunnelWebhook(TUNNEL).catch(
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status });
      expect(listings()).toEqual([]);
      expect(await ownedIds()).toEqual([]);
      // A definitive answer: nothing for the next start to look for.
      expect(await getPendingTunnelWebhooks()).toEqual([]);
    },
  );

  it("does not look for an endpoint after a refused redirect, which never reached PayPal", async () => {
    // What Node's fetch throws for a 3xx under `redirect: "error"`, built as
    // tests/unit/paypal-request-base-fence.test.ts builds it: the reason is
    // only on `cause`.
    stubPayPal([endpoint("WH-ORPHAN", CALLBACK)], {
      onCreate: () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: new Error("unexpected redirect"),
          }),
        ),
    });

    const failure = await registerTunnelWebhook(TUNNEL).catch(
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(PayPalApiError);
    expect(failure).toMatchObject({ status: null, reason: "redirect" });
    expect(listings()).toEqual([]);
    expect(await ownedIds()).toEqual([]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });
});

/**
 * A create whose outcome PayPal Emulator could not establish at all (#925):
 * the answer was lost and the lookup failed too, or ran before PayPal had
 * committed the endpoint. The restart the failure copy suggests gets a new
 * Quick Tunnel URL, so only a record of the OLD callback URL lets the next
 * registration find that endpoint and free the slot it holds.
 */
describe("a registration whose outcome was never established", () => {
  const CALLBACK = `${TUNNEL}${WEBHOOK_PATH}`;
  /** The tunnel a restart came back on. */
  const NEXT_TUNNEL = "https://bold-elk-5678.trycloudflare.com";

  it("leaves a pending entry when the create times out and the lookup fails", async () => {
    calls = recordFetch(
      (call) => {
        if (call.path.startsWith("/v1/oauth2/token")) {
          return json(200, { access_token: "A21AA-token", expires_in: 0 });
        }
        if (call.method === "POST") {
          const signal = call.signal;
          if (!signal) throw new Error("the create carried no abort signal");
          return hangUntilAborted(signal, () => undefined);
        }
        return json(500, { name: "INTERNAL_SERVICE_ERROR" });
      },
      { base: env.API_BASE },
    );

    vi.useFakeTimers();
    try {
      const attempt = registerTunnelWebhook(TUNNEL).catch(
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(240_000);
      const failure = await attempt;

      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status: null });
    } finally {
      vi.useRealTimers();
    }
    expect(await ownedIds()).toEqual([]);
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);

    // The create had landed after all. The restart registers a new URL, and
    // its sweep deletes the endpoint at the old exact URL.
    stubPayPal([endpoint("WH-LOST", CALLBACK)]);

    const registered = await registerTunnelWebhook(NEXT_TUNNEL);

    expect(registered).toEqual({ id: "WH-NEW", profileId: TEST_PROFILE_ID });
    expect(deleted()).toEqual(["WH-LOST"]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("leaves a pending entry when the lookup ran before PayPal committed the endpoint", async () => {
    // The lookup answered, with nothing at the URL yet. That is not a "no".
    stubPayPal([], {
      onCreate: () => json(503, { name: "SERVICE_UNAVAILABLE" }),
    });

    const failure = await registerTunnelWebhook(TUNNEL).catch(
      (err: unknown) => err,
    );

    expect(failure).toMatchObject({ status: 503 });
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);

    stubPayPal([endpoint("WH-LATE", CALLBACK)]);
    await registerTunnelWebhook(NEXT_TUNNEL);

    expect(deleted()).toEqual(["WH-LATE"]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("adopts a pending endpoint at the current URL instead of creating a second", async () => {
    // Same tunnel, registered again (a profile handover back to this app):
    // the endpoint the lost create made is this tunnel's, so it is reused.
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([endpoint("WH-LOST", CALLBACK)]);

    const registered = await registerTunnelWebhook(TUNNEL);

    expect(registered).toEqual({ id: "WH-LOST", profileId: TEST_PROFILE_ID });
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.path.endsWith("/webhooks"),
      ),
    ).toEqual([]);
    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-LOST"]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("never touches an endpoint at any other URL", async () => {
    // Exact match only: any other trycloudflare URL may be a teammate's.
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([
      endpoint(
        "WH-THEIRS",
        "https://other-fox-9999.trycloudflare.com/api/webhooks/paypal",
      ),
      endpoint("WH-PATH", `${TUNNEL}/api/webhooks/other`),
      endpoint("WH-LOOKALIKE", `${CALLBACK}/extra`),
    ]);

    await registerTunnelWebhook(NEXT_TUNNEL);

    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
    // Not listed at the URL: one miss is recorded, and the entry waits for
    // one more list.
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK, missed: true },
    ]);
  });

  it("never touches the pending URL of another profile's app", async () => {
    // The entry is the SECOND app's. This app's token lists an endpoint at
    // the same URL, which is not the one that create asked the other app
    // for, so it is neither deleted nor claimed, and the other app's entry
    // waits for a registration under that app.
    await addPendingTunnelWebhook({
      profileId: SECOND_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([endpoint("WH-THIS-APP", CALLBACK)]);

    await registerTunnelWebhook(NEXT_TUNNEL);

    expect(deleted()).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-NEW"]);
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: SECOND_PROFILE_ID, url: CALLBACK },
    ]);
  });

  it("clears a pending entry once two lists have not found its URL", async () => {
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([]);

    await registerTunnelWebhook(NEXT_TUNNEL);

    // The first list can run seconds after the lost create, on the restart
    // the failure copy asks for, before PayPal lists the endpoint.
    expect(deleted()).toEqual([]);
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK, missed: true },
    ]);

    stubPayPal([endpoint("WH-NEW", `${NEXT_TUNNEL}${WEBHOOK_PATH}`)]);
    await registerTunnelWebhook(NEXT_TUNNEL);

    expect(deleted()).toEqual([]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("sweeps a pending endpoint the second list finds after the first missed it", async () => {
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([]);
    await registerTunnelWebhook(NEXT_TUNNEL);

    // PayPal committed the endpoint after the first restart had looked.
    const LATER_TUNNEL = "https://keen-jay-9012.trycloudflare.com";
    stubPayPal([
      endpoint("WH-NEW", `${NEXT_TUNNEL}${WEBHOOK_PATH}`),
      endpoint("WH-LATE", CALLBACK),
    ]);
    await registerTunnelWebhook(LATER_TUNNEL);

    expect(deleted().sort()).toEqual(["WH-LATE", "WH-NEW"]);
    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("starts the misses over when a create for the URL fails again", async () => {
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    stubPayPal([]);
    await registerTunnelWebhook(NEXT_TUNNEL);

    // Back on the first tunnel's URL, whose create is lost once more.
    stubPayPal([], {
      onCreate: () => json(503, { name: "SERVICE_UNAVAILABLE" }),
    });
    await registerTunnelWebhook(TUNNEL).catch(() => undefined);

    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);
  });

  it("leaves a pending entry when a 201 has no id and nothing is listed yet", async () => {
    stubPayPal([], {
      onCreate: (sent) => json(201, { url: sent.url, event_types: [] }),
    });

    const failure = await registerTunnelWebhook(TUNNEL).catch(
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(PayPalApiError);
    expect(failure).toMatchObject({ status: 201 });
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);
  });

  it("keeps pending entries when the list cannot be read", async () => {
    // Not listed is not the same as could not ask: the entry stays for the
    // next start, and the registration still goes ahead.
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: CALLBACK,
    });
    calls = recordFetch(
      (call) => {
        if (call.path.startsWith("/v1/oauth2/token")) {
          return json(200, { access_token: "A21AA-token", expires_in: 0 });
        }
        if (call.method === "POST") {
          return json(201, { id: "WH-NEW", url: NEXT_TUNNEL, event_types: [] });
        }
        return json(503, { name: "INTERNAL_SERVICE_ERROR" });
      },
      { base: env.API_BASE },
    );

    vi.useFakeTimers();
    try {
      const attempt = registerTunnelWebhook(NEXT_TUNNEL);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await attempt).toEqual({
        id: "WH-NEW",
        profileId: TEST_PROFILE_ID,
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);
  });

  it("holds at most the limit per profile, dropping the oldest", async () => {
    // A run of failures cannot grow the list without bound. Ten is PayPal's
    // per-app endpoint cap: more lost creates than that cannot all hold one.
    const urls = Array.from(
      { length: PENDING_TUNNEL_WEBHOOK_LIMIT + 2 },
      (_, i) => `https://t${i}.trycloudflare.com${WEBHOOK_PATH}`,
    );
    await addPendingTunnelWebhook({
      profileId: SECOND_PROFILE_ID,
      url: CALLBACK,
    });
    for (const url of urls) {
      await addPendingTunnelWebhook({ profileId: TEST_PROFILE_ID, url });
    }
    // Held again: moved to newest, not stored twice.
    await addPendingTunnelWebhook({
      profileId: TEST_PROFILE_ID,
      url: urls[2] ?? "",
    });

    const held = await getPendingTunnelWebhooks();
    expect(
      held
        .filter((entry) => entry.profileId === TEST_PROFILE_ID)
        .map((entry) => entry.url),
    ).toEqual([...urls.slice(3), urls[2]]);
    // Another profile's entry is not evicted by this one's failures.
    expect(held).toContainEqual({
      profileId: SECOND_PROFILE_ID,
      url: CALLBACK,
    });
  });

  it.each([
    { stored: "not json", why: "unparseable" },
    { stored: '{"profileId":"p","url":"u"}', why: "not a list" },
  ])("reads an $why stored value as nothing pending", async ({ stored }) => {
    await setConfig("paypal_emulator_pending_tunnel_webhooks", stored);

    expect(await getPendingTunnelWebhooks()).toEqual([]);
  });

  it("skips malformed entries and keeps the rest", async () => {
    await setConfig(
      "paypal_emulator_pending_tunnel_webhooks",
      JSON.stringify([
        null,
        "https://bare.trycloudflare.com",
        { profileId: "", url: CALLBACK },
        { profileId: TEST_PROFILE_ID, url: 5 },
        { profileId: TEST_PROFILE_ID, url: CALLBACK },
      ]),
    );

    expect(await getPendingTunnelWebhooks()).toEqual([
      { profileId: TEST_PROFILE_ID, url: CALLBACK },
    ]);
  });
});

describe("unregisterTunnelWebhook", () => {
  it("deletes the endpoint and forgets it", async () => {
    await addOwnedTunnelWebhook("WH-LIVE", TEST_PROFILE_ID);
    stubPayPal([endpoint("WH-LIVE", `${TUNNEL}${WEBHOOK_PATH}`)]);

    await expect(unregisterTunnelWebhook("WH-LIVE")).resolves.toBe(true);

    expect(deleted()).toEqual(["WH-LIVE"]);
    expect(await ownedIds()).toEqual([]);
  });

  it("keeps the entry when PayPal cannot be reached", async () => {
    // Stopping a tunnel never blocks on PayPal, so the id has to stay owned
    // for the next start's sweep to retry the delete.
    await addOwnedTunnelWebhook("WH-LIVE", TEST_PROFILE_ID);
    stubPayPal([], {
      onDelete: () => json(503, { name: "INTERNAL_SERVICE_ERROR" }),
    });

    await expect(unregisterTunnelWebhook("WH-LIVE")).rejects.toThrow();

    expect(await ownedIds()).toEqual(["WH-LIVE"]);
  });

  it("deletes as the owning profile while another one is active", async () => {
    // The retry after a failed release: the endpoint was registered under
    // the second app, and the developer is now on the first. Only the app
    // that holds an endpoint can delete it. Any other app's token gets the
    // 404 INVALID_RESOURCE_ID sandbox answers for an id it does not hold
    // (measured 2026-10-01: DELETE /v1/notifications/webhooks/<unknown id>),
    // and deletePayPalWebhookEndpoint reads a 404 as "already gone". So asked
    // as the active profile, PayPal Emulator dropped its record of an endpoint that
    // was still live in the other app.
    const ownerClientId = "second-sandbox-client";
    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({
        id: SECOND_PROFILE_ID,
        label: "Second sandbox",
        clientId: ownerClientId,
      }),
    ]);
    await addOwnedTunnelWebhook("WH-LIVE", SECOND_PROFILE_ID);
    const liveAtPayPal = new Set(["WH-LIVE"]);
    calls = recordFetch(
      (call) => {
        if (call.path.startsWith("/v1/oauth2/token")) {
          const basic = (call.headers.Authorization ?? "").replace(
            /^Basic /,
            "",
          );
          const clientId = Buffer.from(basic, "base64")
            .toString()
            .split(":")[0];
          return json(200, {
            access_token: `token-for-${clientId}`,
            expires_in: 0,
          });
        }
        const target = /^\/v1\/notifications\/webhooks\/(.+)$/.exec(call.path);
        if (target && call.method === "DELETE") {
          if (
            call.headers.Authorization !== `Bearer token-for-${ownerClientId}`
          ) {
            return json(404, { name: "INVALID_RESOURCE_ID" });
          }
          liveAtPayPal.delete(target[1] ?? "");
          return new Response(null, { status: 204 });
        }
        throw new Error(`no stubbed answer for ${call.method} ${call.path}`);
      },
      { base: env.API_BASE },
    );

    await unregisterTunnelWebhook("WH-LIVE");

    expect([...liveAtPayPal]).toEqual([]);
    expect(await ownedIds()).toEqual([]);
  });

  it("keeps the entry and sends nothing while offline", async () => {
    // Started online, switched to the emulator, then stopped. Offline every
    // request goes to the emulator, which answers a delete for a sandbox id
    // with a 404 the delete reads as "already gone": that forgot an endpoint
    // still live in the sandbox app, after sending the owner's real sandbox
    // pair to the emulator's token endpoint.
    await addOwnedTunnelWebhook("WH-LIVE", SECOND_PROFILE_ID);
    stubPayPal([]);
    env.offline = true;

    // False, so a handover keeps routing an endpoint that is still live.
    await expect(unregisterTunnelWebhook("WH-LIVE")).resolves.toBe(false);

    expect(calls).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-LIVE"]);
  });

  it("drops an entry whose owning profile was deleted", async () => {
    // No stored credentials can delete it and no start sweeps it, since each
    // sweep reads only its own profile's entries. Kept, it would never leave.
    await addOwnedTunnelWebhook("WH-ORPHAN", "deleted-sandbox");
    stubPayPal([]);

    await expect(unregisterTunnelWebhook("WH-ORPHAN")).resolves.toBe(true);

    expect(calls).toEqual([]);
    expect(await ownedIds()).toEqual([]);
  });

  it("keeps an entry whose owner may be a profile PayPal Emulator could not read", async () => {
    // One unreadable profile entry: the missing owner may be that one, so
    // its absence is no proof the profile is gone.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID, secret: "" }),
    ]);
    await addOwnedTunnelWebhook("WH-LIVE", SECOND_PROFILE_ID);
    stubPayPal([]);

    await expect(unregisterTunnelWebhook("WH-LIVE")).rejects.toThrow(
      SECOND_PROFILE_ID,
    );

    expect(calls).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-LIVE"]);
  });

  it("does nothing at all without a stored profile", async () => {
    // Nothing to authenticate as. A token exchange here would throw where
    // the caller expects a quiet no-op on the way out of a session.
    await addOwnedTunnelWebhook("WH-LIVE", TEST_PROFILE_ID);
    stubPayPal([]);
    await clearStoredProfiles();

    await expect(unregisterTunnelWebhook("WH-LIVE")).resolves.toBe(false);

    expect(calls).toEqual([]);
    expect(await ownedIds()).toEqual(["WH-LIVE"]);
  });
});
