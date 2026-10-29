import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as PollerModule from "@/lib/poller";
import type * as TunnelModule from "@/lib/tunnel";
import type { TunnelState } from "@/types";
import { tempDataDir } from "../support/temp-data-dir";

/**
 * Every Server Action refuses a caller that is not this machine, unless it is
 * named below as read-only.
 *
 * `assertLocalRequest` (app/actions/result) is a manual call at the top of
 * each action, not a wrapper, with nothing checking that every action makes
 * it, and that is how most mutating actions went unguarded after #144 guarded
 * the first few (#525): proxy.ts 404s a tunnelled request, but Next's own
 * docs say to verify inside every Server Function too, because the proxy is
 * one gate and not the authorisation.
 *
 * So this file enumerates the actions at RUNTIME, from what each "use server"
 * module actually exports, and calls every one with a tunnelled Host and then
 * with a drive-by page's Origin. An action added without the guard, or one
 * that loses it, runs instead of refusing and fails here by name. It proves
 * the refusal, not merely that the call appears in the source, and the
 * existing sentences are what a refused caller reads.
 *
 * Unit-tested rather than driven over HTTP for the reason
 * destructive-action-gate.test.ts gives: proxy.ts answers a non-loopback Host
 * with an empty 404 before any action runs, so the action's own refusal is
 * only reachable from here.
 */

tempDataDir("server-action-local-gate", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/** The headers the mocked `headers()` answers with for the next call. */
let requestHeaders: Record<string, string> = {};

vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
}));

// An action missing its guard would run on and revalidate; that needs a Next
// request context, and the failure this file reports should be the missing
// refusal rather than a revalidation error.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The two process seams an unguarded action would reach. `startTunnel` spawns
// cloudflared and opens a public Quick Tunnel to this machine, and
// `startPollingAction` arms the poller's timer in this worker; the regression
// this file catches must fail by name, not expose the machine or leave a timer
// running. Same two seams destructive-action-gate.test.ts stubs, but partial
// rather than whole: that spec loads only the reset, tunnel and MCP actions,
// while this one imports every action module, and credentials.ts needs
// `withTunnelWebhookHandover` and `reanchorPolling` from these same modules, so
// every export other than the process seams below stays genuine.
const IDLE_TUNNEL: TunnelState = {
  active: false,
  url: null,
  webhookId: null,
  error: null,
  webhookError: null,
  reconnecting: false,
  reconnectAttempt: 0,
};
vi.mock("@/lib/tunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof TunnelModule>()),
  startCloudflared: vi.fn(async () => "https://x.trycloudflare.com"),
  stopCloudflared: vi.fn(),
  getTunnelState: () => IDLE_TUNNEL,
}));
vi.mock("@/lib/poller", async (importOriginal) => {
  const actual = await importOriginal<typeof PollerModule>();
  return {
    ...actual,
    startPolling: vi.fn(async () => actual.getPollerState()),
    stopPolling: vi.fn(),
  };
});

/**
 * Server Actions that may answer any caller, each with the reason it is safe.
 * Keep this short and every reason concrete: an entry here is an action a
 * tunnelled or cross-origin caller is allowed to run.
 */
const READ_ONLY: Readonly<Record<string, string>> = {
  getPollingStatus: "returns the poller's in-memory state and changes nothing",
  getTunnelStatus:
    "returns the tunnel's in-memory state; the header chip polls it",
  getWebhookEventDetail:
    "reads one stored webhook event for the payload drawer and writes nothing",
};

const ACTIONS_DIR = "app/actions";

/** Only "use server" modules: every export in one is a callable endpoint. */
const actionFiles = readdirSync(ACTIONS_DIR)
  .filter((name) => name.endsWith(".ts"))
  .filter((name) =>
    /^\s*["']use server["'];/m.test(
      readFileSync(join(ACTIONS_DIR, name), "utf8"),
    ),
  )
  .sort();

type ServerAction = () => Promise<unknown>;

/** A "use server" module can only export async functions (Next refuses the build otherwise). */
function isServerAction(value: unknown): value is ServerAction {
  return typeof value === "function";
}

interface Exported {
  file: string;
  name: string;
  action: ServerAction;
}

// Dynamic because the specifiers are discovered above, not written here: a
// new action module is covered without anyone editing this file. Deferred for
// the second reason too: the data dir above has to be in the environment
// before the actions' module graph first reads it (tests/support/temp-data-dir.ts).
const exported: Exported[] = (
  await Promise.all(
    actionFiles.map(async (file) => {
      const exports: Record<string, unknown> = await import(
        join(process.cwd(), ACTIONS_DIR, file)
      );
      return Object.entries(exports).flatMap(([name, value]) =>
        isServerAction(value) ? [{ file, name, action: value }] : [],
      );
    }),
  )
).flat();

const gated = exported.filter(({ name }) => !(name in READ_ONLY));

const TUNNELLED = { host: "friendly-turtle-runs.trycloudflare.com" };
const DRIVE_BY = {
  host: "127.0.0.1:2999",
  origin: "https://evil.example.com",
};

describe("the Server Action enumeration", () => {
  it("finds the actions to check", () => {
    // An enumeration that stopped finding modules would make every case
    // below vacuous, so two known actions and a floor are pinned.
    const byName = new Map(exported.map(({ name, file }) => [name, file]));
    expect(byName.get("syncAll")).toBe("sync.ts");
    expect(byName.get("deleteWebhookEndpoint")).toBe("webhook.ts");
    expect(gated.length).toBeGreaterThan(50);
  });

  it("has no read-only entry naming something that is not a Server Action", () => {
    const names = new Set(exported.map(({ name }) => name));
    expect(Object.keys(READ_ONLY).filter((name) => !names.has(name))).toEqual(
      [],
    );
  });
});

describe.each(gated)("$name ($file)", ({ action }) => {
  it("refuses a tunnelled request with the localhost sentence", async () => {
    requestHeaders = TUNNELLED;
    await expect(action()).rejects.toThrow(
      /^The \S.* only accepts requests addressed to localhost\.$/,
    );
  });

  it("refuses a loopback request carrying a remote Origin", async () => {
    requestHeaders = DRIVE_BY;
    await expect(action()).rejects.toThrow(
      /^The \S.* refuses cross-origin requests\.$/,
    );
  });
});

// Deferred like the action modules above, for the same data-dir reason.
const { assertLocalRequest } = await import("@/app/actions/result");

/**
 * PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186) widens the Host half of the gate and
 * nothing else: a server-side caller under a listed Host passes, a browser
 * page served from it is still refused by the Origin half, and a Cloudflare
 * edge header still marks it as the tunnel.
 */
describe("assertLocalRequest with PAYPAL_EMULATOR_TRUSTED_HOSTS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["10.0.2.2:2999", "paypal-emulator:2999", "PAYPAL-EMULATOR:2999"])(
    "passes %s with no Origin once it is listed, and refuses it before",
    async (host) => {
      requestHeaders = { host };
      await expect(assertLocalRequest("data reset")).rejects.toThrow(
        "The data reset only accepts requests addressed to localhost.",
      );

      vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2,paypal-emulator");
      await expect(assertLocalRequest("data reset")).resolves.toBeUndefined();
    },
  );

  it("still refuses the trusted Host's own Origin", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
    requestHeaders = { host: "10.0.2.2:2999", origin: "http://10.0.2.2:2999" };
    await expect(assertLocalRequest("data reset")).rejects.toThrow(
      "The data reset refuses cross-origin requests.",
    );
  });

  it("still refuses a Cloudflare edge header under the trusted Host", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
    requestHeaders = {
      host: "10.0.2.2:2999",
      "cf-connecting-ip": "203.0.113.9",
    };
    await expect(assertLocalRequest("data reset")).rejects.toThrow(
      "The data reset only accepts requests addressed to localhost.",
    );
  });
});
