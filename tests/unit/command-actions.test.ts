import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMAND_ACTION_DEFS,
  SIMULATABLE_EVENT_TYPES,
  commandActionsForMode,
  commandOutcome,
  resourceForEvent,
  type CommandActionDef,
  type PayPalEmulatorMode,
} from "@/lib/command-actions";
import { TRACKED_EVENTS } from "@/lib/coverage";
import { SCENARIO_STOPPED, SYNC_FAILED } from "@/lib/mode-copy";
import { at } from "../support/at";

/**
 * The command palette's Action registry (#95).
 *
 * Two guarantees this file holds, both of which a future edit would otherwise
 * break silently:
 *
 *   1. Every registry entry names a REAL Server Action. The registry maps a
 *      label to an action name; if that action is renamed or deleted, the
 *      palette would fire nothing. This is the same @action-style source check
 *      the e2e coverage gate uses (tests/unit/action-coverage.test.ts), turned
 *      on the registry: the set of action names it references must be a subset
 *      of the exported Server Actions.
 *
 *   2. The mode gate offers the right verbs. Journeys fabricate history, so
 *      they are offline-only; sync and poll-mode need a real PayPal account,
 *      so they are sandbox-only. A drift in either would put a verb in front
 *      of the developer that the Server Action then refuses.
 *
 * Plus: SIMULATABLE_EVENT_TYPES is a client-safe mirror of lib/coverage's
 * server-only catalogue, so it is checked against the source of truth here.
 */

// ── Server-action exports, scanned the same way action-coverage does ─────────

const ACTION_DIRS = ["app/actions"];
const EXPORTED_FN = /^export\s+(?:async\s+)?function\s+(\w+)\s*[(<]/gm;

function serverActionNames(): Set<string> {
  const names = new Set<string>();
  const files = ACTION_DIRS.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(dir, f)),
  );
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    // Only "use server" modules: every export in one is a callable endpoint.
    if (!/^\s*["']use server["'];/m.test(source)) continue;
    for (const match of source.matchAll(EXPORTED_FN)) names.add(at(match, 1));
  }
  return names;
}

const MODES: readonly PayPalEmulatorMode[] = ["offline", "sandbox", "snapshot"];

describe("command action registry", () => {
  it("is non-trivial", () => {
    // A registry that collapsed to nothing would make every check below pass
    // vacuously. Fixed verbs + one per simulatable event + one per journey.
    expect(COMMAND_ACTION_DEFS.length).toBeGreaterThan(20);
  });

  it("only names real Server Actions", () => {
    const actions = serverActionNames();
    // Guard against a broken scan making the subset check vacuous.
    expect(actions.has("syncAll")).toBe(true);
    expect(actions.has("startTunnel")).toBe(true);

    const missing = COMMAND_ACTION_DEFS.map((d) => d.action)
      .filter((name) => !actions.has(name))
      .sort();
    expect(missing).toEqual([]);
  });

  it("gives every entry a unique id", () => {
    const ids = COMMAND_ACTION_DEFS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("offers every entry in at least one mode", () => {
    for (const def of COMMAND_ACTION_DEFS) {
      expect(def.modes.length).toBeGreaterThan(0);
      for (const mode of def.modes) expect(MODES).toContain(mode);
    }
  });
});

describe("commandActionsForMode gating", () => {
  it("offers journeys offline but never online", () => {
    const journeyId = (mode: PayPalEmulatorMode) =>
      commandActionsForMode(mode).some((d) => d.action === "runJourneyAction");
    expect(journeyId("offline")).toBe(true);
    expect(journeyId("sandbox")).toBe(false);
  });

  it("offers sync and poll-mode online but never offline", () => {
    const has = (mode: PayPalEmulatorMode, action: string) =>
      commandActionsForMode(mode).some((d) => d.action === action);
    for (const action of ["syncAll", "startPollingAction"]) {
      expect(has("offline", action)).toBe(false);
      expect(has("sandbox", action)).toBe(true);
    }
  });

  it("offers 'Switch to Sandbox' only offline, and 'Switch to offline' only online", () => {
    const ids = (mode: PayPalEmulatorMode) =>
      commandActionsForMode(mode).map((d) => d.id);
    expect(ids("offline")).toContain("mode-sandbox");
    expect(ids("offline")).not.toContain("mode-offline");
    expect(ids("sandbox")).toContain("mode-offline");
    expect(ids("sandbox")).not.toContain("mode-sandbox");
  });

  it("offers the tunnel and a fire-event on both API targets", () => {
    for (const mode of ["offline", "sandbox"] as const) {
      const defs = commandActionsForMode(mode);
      expect(defs.some((d) => d.action === "startTunnel")).toBe(true);
      expect(defs.some((d) => d.action === "sandboxFireMockWebhook")).toBe(
        true,
      );
    }
  });

  it("offers the sandbox snapshot only its way out, and its way in only on the sandbox (#292)", () => {
    const ids = (mode: PayPalEmulatorMode) =>
      commandActionsForMode(mode).map((d) => d.id);
    expect(ids("snapshot")).toEqual(["snapshot-leave"]);
    expect(ids("sandbox")).toContain("snapshot-enter");
    expect(ids("offline")).not.toContain("snapshot-enter");
  });
});

describe("SIMULATABLE_EVENT_TYPES mirror", () => {
  it("matches lib/coverage's simulatable catalogue exactly", () => {
    const canonical = TRACKED_EVENTS.filter((e) => e.simulatable)
      .map((e) => e.type)
      .sort();
    expect([...SIMULATABLE_EVENT_TYPES].sort()).toEqual(canonical);
  });

  it("gives one fire-event command per simulatable type", () => {
    const fired = COMMAND_ACTION_DEFS.filter(
      (d) => d.action === "sandboxFireMockWebhook",
    )
      .map((d) => (d.params?.kind === "fireEvent" ? d.params.eventType : ""))
      .sort();
    expect(fired).toEqual([...SIMULATABLE_EVENT_TYPES].sort());
  });
});

// ── What the palette reports ────────────────────────────────────────────────

/** The registry entry for an id, so a test names the real verb. */
function def(id: string): CommandActionDef {
  const found = COMMAND_ACTION_DEFS.find((d) => d.id === id);
  if (!found) throw new Error(`no command action with id ${id}`);
  return found;
}

const IDLE_TUNNEL = {
  active: false,
  url: null,
  webhookId: null,
  error: null,
  webhookError: null,
  reconnecting: false,
  reconnectAttempt: 0,
};

const IDLE_POLLER = {
  active: false,
  intervalMs: 10_000,
  lastPollAt: null,
  lastError: null,
  eventsSeen: 0,
  eventsForwarded: 0,
  consecutiveFailures: 0,
  backoffMs: 0,
};

describe("commandOutcome — tunnel", () => {
  it("reports the action's own refusal verbatim", () => {
    // The one failure a developer can fix themselves; inventing our own
    // wording would bury the install command.
    const message =
      "cloudflared binary not installed. Run npm run tunnel:install.";
    expect(
      commandOutcome(def("tunnel-start"), {
        kind: "tunnel",
        state: { ...IDLE_TUNNEL, error: message },
      }),
    ).toEqual({ ok: false, message });
  });

  it("links an enabled tunnel to the feed", () => {
    expect(
      commandOutcome(def("tunnel-start"), {
        kind: "tunnel",
        state: {
          ...IDLE_TUNNEL,
          active: true,
          url: "https://x.trycloudflare.com",
        },
      }),
    ).toEqual({
      ok: true,
      message: "Webhook tunnel enabled.",
      link: { href: "/dashboard/webhooks", label: "View feed" },
    });
  });

  it("fails an active tunnel whose webhook registration was refused", () => {
    // The tunnel is up but no event will arrive — reporting success here
    // would leave the developer waiting for deliveries forever.
    const outcome = commandOutcome(def("tunnel-start"), {
      kind: "tunnel",
      state: {
        ...IDLE_TUNNEL,
        active: true,
        webhookError: "PayPal webhook registration failed: 401",
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/registration failed/);
  });

  it("treats reconnecting as in-progress, not failed", () => {
    const outcome = commandOutcome(def("tunnel-start"), {
      kind: "tunnel",
      state: { ...IDLE_TUNNEL, reconnecting: true, reconnectAttempt: 1 },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toMatch(/reconnecting/);
  });

  it("names the affected deliveries and next step when the tunnel neither starts nor errors", () => {
    expect(
      commandOutcome(def("tunnel-start"), {
        kind: "tunnel",
        state: IDLE_TUNNEL,
      }),
    ).toEqual({
      ok: false,
      message:
        "PayPal Emulator could not start the webhook tunnel, so incoming PayPal events will not reach your app. Try again, then check the terminal if it still fails.",
    });
  });

  it("always succeeds on stop", () => {
    expect(
      commandOutcome(def("tunnel-stop"), {
        kind: "tunnel",
        state: IDLE_TUNNEL,
      }),
    ).toEqual({ ok: true, message: "Webhook tunnel stopped." });
  });
});

describe("commandOutcome — poll mode", () => {
  it("surfaces the online-only refusal", () => {
    const message = "Polling is online-only.";
    expect(
      commandOutcome(def("poll-start"), {
        kind: "poller",
        state: { ...IDLE_POLLER, lastError: message },
      }),
    ).toEqual({ ok: false, message });
  });

  it("links a started relay to the feed", () => {
    const outcome = commandOutcome(def("poll-start"), {
      kind: "poller",
      state: { ...IDLE_POLLER, active: true },
    });
    expect(outcome).toEqual({
      ok: true,
      message: "Poll-mode relay started.",
      link: { href: "/dashboard/webhooks", label: "View feed" },
    });
  });

  it("names the affected deliveries and next step when poll mode does not start", () => {
    expect(
      commandOutcome(def("poll-start"), { kind: "poller", state: IDLE_POLLER }),
    ).toEqual({
      ok: false,
      message:
        "PayPal Emulator could not start poll mode, so PayPal events will not be relayed to your app. Try again, then check the terminal if it still fails.",
    });
  });

  it("always succeeds on stop", () => {
    expect(
      commandOutcome(def("poll-stop"), { kind: "poller", state: IDLE_POLLER }),
    ).toEqual({ ok: true, message: "Poll-mode relay stopped." });
  });
});

describe("commandOutcome — sync and mode", () => {
  it("confirms a sync, and passes the action's own refusal through", () => {
    expect(
      commandOutcome(def("sync-all"), {
        kind: "sync",
        result: { success: true },
      }),
    ).toEqual({ ok: true, message: "Synced real PayPal data." });

    // Whatever the Server Action said, verbatim: a message the palette
    // invented instead would drift from what every other surface reports
    // for the same failure.
    const refusal = "PayPal rejected the client credentials (invalid_client).";
    expect(
      commandOutcome(def("sync-all"), {
        kind: "sync",
        result: { success: false, error: refusal },
      }),
    ).toEqual({ ok: false, message: refusal });
  });

  it("refuses to call a partial sync a clean success", () => {
    // A full sync attempts each data type independently, so it can write
    // three and lose one. Reported the way the half-failed tunnel above is:
    // the palette's tick would otherwise be the only thing the developer
    // sees, and the missing data type surfaces hours later as an empty page.
    const outcome = commandOutcome(def("sync-all"), {
      kind: "sync",
      result: {
        success: true,
        counts: { plans: 2 },
        failures: [{ type: "transactions", error: "PayPal returned 403" }],
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("transactions did not sync");
    expect(outcome.message).toContain("PayPal returned 403");
    expect(outcome.message).toContain("Every other data type was updated");
  });

  it.each([
    ["missing", {}],
    ["empty", { error: "" }],
  ] as const)(
    "gives a failed sync and mode switch the full contract when the error is %s",
    (_label, failure) => {
      expect(
        commandOutcome(def("sync-all"), {
          kind: "sync",
          result: { success: false, ...failure },
        }).message,
      ).toBe(SYNC_FAILED);
      expect(
        commandOutcome(def("mode-sandbox"), {
          kind: "sync",
          result: { success: false, ...failure },
        }).message,
      ).toBe(
        "PayPal Emulator could not switch to Sandbox mode, so offline data is still active. Try again, then check the terminal if it still fails.",
      );
    },
  );

  it("confirms the switch to Sandbox", () => {
    expect(
      commandOutcome(def("mode-sandbox"), {
        kind: "sync",
        result: { success: true },
      }),
    ).toEqual({ ok: true, message: "Switched to Sandbox mode." });
  });

  it("tells the two void verbs apart", () => {
    expect(commandOutcome(def("mode-offline"), { kind: "void" })).toEqual({
      ok: true,
      message: "Switched to offline mode.",
    });
    expect(commandOutcome(def("sample-reload"), { kind: "void" })).toEqual({
      ok: true,
      message: "Sample data reloaded.",
    });
  });
});

describe("commandOutcome — sandbox mutations", () => {
  const base = { endpoint: "/v2/checkout/orders", method: "POST" } as const;

  it("names the created order and links to its row", () => {
    const outcome = commandOutcome(def("create-order"), {
      kind: "sandbox",
      result: { ...base, success: true, meta: { orderId: "ORD-1A2B" } },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain("ORD-1A2B");
    expect(outcome.link).toEqual({
      href: "/dashboard/payments/ORD-1A2B",
      label: "View order",
    });
  });

  it("offers no link when the order carries no id", () => {
    const outcome = commandOutcome(def("create-order"), {
      kind: "sandbox",
      result: { ...base, success: true },
    });
    expect(outcome).toEqual({ ok: true, message: "Order created." });
  });

  it("reports a refused order without claiming a link", () => {
    const outcome = commandOutcome(def("create-order"), {
      kind: "sandbox",
      result: {
        ...base,
        success: false,
        error: "PayPal refused the order (UNPROCESSABLE_ENTITY).",
      },
    });
    expect(outcome).toEqual({
      ok: false,
      message: "PayPal refused the order (UNPROCESSABLE_ENTITY).",
    });
  });

  it.each([
    ["missing", {}],
    ["empty", { error: "" }],
  ] as const)(
    "gives sandbox mutations the full contract when the error is %s",
    (_label, failure) => {
      expect(
        commandOutcome(def("create-order"), {
          kind: "sandbox",
          result: { ...base, success: false, ...failure },
        }).message,
      ).toBe(
        "PayPal Emulator could not create the order, so nothing was added. Open Test Lab to check the request, then try again.",
      );
      expect(
        commandOutcome(def("fire-PAYMENT.CAPTURE.COMPLETED"), {
          kind: "sandbox",
          result: { ...base, success: false, ...failure },
        }).message,
      ).toBe(
        "PayPal Emulator could not fire PAYMENT.CAPTURE.COMPLETED, so your app may not have received it. Check the forward target in Settings and your handler, then try again.",
      );
    },
  );

  it("names the event it fired and links to the feed", () => {
    const fire = COMMAND_ACTION_DEFS.find(
      (d) =>
        d.action === "sandboxFireMockWebhook" &&
        d.params?.kind === "fireEvent" &&
        d.params.eventType === "PAYMENT.CAPTURE.COMPLETED",
    );
    expect(fire).toBeTruthy();
    const outcome = commandOutcome(fire!, {
      kind: "sandbox",
      result: { ...base, success: true },
    });
    expect(outcome).toEqual({
      ok: true,
      message: "Fired PAYMENT.CAPTURE.COMPLETED.",
      link: { href: "/dashboard/webhooks", label: "View feed" },
    });

    // The no-forward-URL refusal is the action's, and must reach the toast.
    const refused = commandOutcome(fire!, {
      kind: "sandbox",
      result: {
        ...base,
        success: false,
        error: "No forward target is set.",
      },
    });
    expect(refused).toEqual({
      ok: false,
      message: "No forward target is set.",
    });
  });
});

describe("commandOutcome — journeys and catalog", () => {
  it("counts a journey's steps and links to the feed", () => {
    const journey = COMMAND_ACTION_DEFS.find(
      (d) => d.action === "runJourneyAction",
    )!;
    const outcome = commandOutcome(journey, {
      kind: "journey",
      result: {
        journeyId:
          journey.params?.kind === "journey" ? journey.params.journeyId : "",
        success: true,
        steps: [
          { label: "a", ok: true },
          { label: "b", ok: true },
        ],
      },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toBe("Journey complete: 2 steps.");
    expect(outcome.link?.href).toBe("/dashboard/webhooks");

    expect(
      commandOutcome(journey, {
        kind: "journey",
        result: {
          journeyId: "x",
          success: false,
          steps: [],
          error: "Journeys are offline-only.",
        },
      }),
    ).toEqual({ ok: false, message: "Journeys are offline-only." });
  });

  it.each([
    ["missing", {}],
    ["empty", { error: "" }],
  ] as const)(
    "gives scenarios and catalog applies the full contract when the error is %s",
    (_label, failure) => {
      const journey = COMMAND_ACTION_DEFS.find(
        (d) => d.action === "runJourneyAction",
      );
      expect(journey).toBeTruthy();
      if (!journey) return;

      expect(
        commandOutcome(journey, {
          kind: "journey",
          result: {
            journeyId: "synthetic-scenario",
            success: false,
            steps: [],
            ...failure,
          },
        }).message,
      ).toBe(SCENARIO_STOPPED);
      expect(
        commandOutcome(def("catalog-apply"), {
          kind: "catalog",
          result: { success: false, ...failure },
        }).message,
      ).toBe(
        "PayPal Emulator could not apply the catalog, so this environment may still differ from the file. Review the Catalog page, then try again.",
      );
    },
  );

  it("never reads a blocked catalog apply as a reconciliation", () => {
    // applyCatalogAction resolves success:true having written nothing when an
    // immutable change blocks it — the same trap the MCP tool guards.
    const outcome = commandOutcome(def("catalog-apply"), {
      kind: "catalog",
      result: { success: true, blocked: true, applied: [] },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/blocked/i);
  });

  it("counts what a clean apply wrote", () => {
    const outcome = commandOutcome(def("catalog-apply"), {
      kind: "catalog",
      result: {
        success: true,
        applied: [
          { kind: "product", action: "create", id: "P1", name: "p" },
          { kind: "plan", action: "update", id: "PL1", name: "q" },
        ] as never,
      },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain("2 change(s)");
    expect(outcome.link?.href).toBe("/dashboard/catalog");
  });

  it("reports a failed apply", () => {
    expect(
      commandOutcome(def("catalog-apply"), {
        kind: "catalog",
        result: { success: false, error: "Catalog file did not parse." },
      }),
    ).toEqual({ ok: false, message: "Catalog file did not parse." });
  });
});

describe("resourceForEvent", () => {
  const records = [
    { type: "event" as const, id: "EV-1", label: "e", sub: "", href: "/x" },
    {
      type: "transaction" as const,
      id: "TXN-9",
      label: "t",
      sub: "",
      href: "/x",
    },
    { type: "order" as const, id: "ORD-1", label: "o", sub: "", href: "/x" },
    {
      type: "subscriber" as const,
      id: "SUB-1",
      label: "s",
      sub: "",
      href: "/x",
    },
  ];

  it("seeds a subscription event with a subscriber", () => {
    expect(resourceForEvent("BILLING.SUBSCRIPTION.ACTIVATED", records)).toEqual(
      { id: "SUB-1", type: "subscription" },
    );
  });

  it("seeds a payment event with the newest payment, order or transaction", () => {
    // The index is newest-first, so the first payment-ish row wins — here the
    // reporting transaction, which is a legitimate resource id.
    expect(resourceForEvent("PAYMENT.CAPTURE.COMPLETED", records)).toEqual({
      id: "TXN-9",
      type: "order",
    });
  });

  it("returns undefined rather than seeding from the wrong family", () => {
    const eventsOnly = [at(records, 0)];
    expect(
      resourceForEvent("PAYMENT.CAPTURE.COMPLETED", eventsOnly),
    ).toBeUndefined();
    expect(
      resourceForEvent("BILLING.SUBSCRIPTION.ACTIVATED", eventsOnly),
    ).toBeUndefined();
  });
});
