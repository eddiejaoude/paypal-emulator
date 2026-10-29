import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as PollerModule from "@/lib/poller";
import type * as TunnelModule from "@/lib/tunnel";
import type { TunnelState } from "@/types";
import { tempDataDir } from "../support/temp-data-dir";

/**
 * Every Server Action that calls PayPal or writes the database refuses in the
 * sandbox snapshot (#292), with a sentence naming the snapshot, unless it is
 * listed below with the reason it may run there.
 *
 * The issue's first acceptance criterion is that the refusals are enumerated
 * rather than discovered by a developer, so the enumeration is done at
 * RUNTIME, from what each "use server" module exports, the way
 * server-action-local-gate.test.ts does it: an action added without
 * `refuseInSnapshot`, or one that loses it, runs instead of refusing and
 * fails here by name. Each action is called with no arguments on purpose:
 * the refusal has to come before any argument is read, or a malformed call
 * would be refused for the wrong reason and a well-formed one would run.
 *
 * Nothing may reach the network while this runs: `fetch` is spied and must
 * stay uncalled, which is the "no network calls" half of the state proven
 * across every action at once.
 */

const dir = tempDataDir("snapshot-action-gate", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

// Into the snapshot before any module under test reads state.json: the seeded
// profile is the active one, so the snapshot resolves to its file.
const stateFile = join(dir, "state.json");
const seeded = JSON.parse(readFileSync(stateFile, "utf8")) as {
  dataSource: string;
};
writeFileSync(
  stateFile,
  `${JSON.stringify({ ...seeded, dataSource: "snapshot" }, null, 2)}\n`,
  { mode: 0o600 },
);

vi.mock("next/headers", () => ({
  // A loopback request with no Origin: the one `assertLocalRequest` lets
  // through, so what refuses below is the snapshot and nothing else.
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The same two process seams server-action-local-gate.test.ts stubs, for the
// same reason: an action that forgot the gate must fail by name here, not
// open a public tunnel or arm a timer in this worker.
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
 * The Server Actions that may run in the snapshot, each with the reason.
 * Keep every reason concrete: an entry here is an action the snapshot lets
 * through, and "it is harmless" is not a reason.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  // Reads.
  getPollingStatus: "returns the poller's in-memory state",
  getTunnelStatus: "returns the tunnel's in-memory state",
  getWebhookEventDetail: "reads one stored delivery for the payload drawer",
  getDiagnosticBundle:
    "reads local state; its health checks skip every PayPal call in the snapshot",
  exportFixtureLibrary: "reads the stored rows into a download",
  exportDebugSession:
    "reads one journey's stored evidence into a download (#360)",
  loadExplorerOperation: "reads the bundled OpenAPI spec",
  revealCredentialProfile: "reads one stored profile from state.json",
  // Leaving, or entering.
  switchToSandbox:
    "Go back online: points PayPal Emulator at PayPal's sandbox and syncs nothing",
  loadMockData:
    "leaves for the emulator; it seeds offline.db, never the sandbox file",
  enterSandboxSnapshot: "already in the snapshot, so it changes nothing",
  // Stops. Neither can be running: entering is refused while either is.
  stopPollingAction: "clears a timer that cannot be armed in the snapshot",
  stopTunnel: "stops a tunnel that cannot be running in the snapshot",
  // Settings in state.json, or files outside the data: no PayPal call and
  // no write to the snapshot's database.
  updateSyncDays: "stores the window the NEXT sync will use",
  updateTransactionFilters: "stores the filters the NEXT sync will send",
  updateChaosSettings: "stores the emulator's chaos settings",
  updateCassetteMode: "stores the proxy's cassette mode",
  updateCassetteStrict: "stores the proxy's cassette strictness",
  saveRequestViewAction:
    "stores a named filter query in state.json, read on the Requests page",
  deleteRequestViewAction: "removes a named filter query from state.json",
  removeCassette: "deletes a cassette file, which is not the database",
  saveCatalogAction: "writes paypal.catalog.ts, the developer's source file",
  toggleMcp: "stores whether the MCP endpoint answers",
  saveForwardTarget:
    "stores the webhook forward target in state.json; nothing is sent",
  dismissFirstSessionCard:
    "stores the Overview card's dismissal in state.json; nothing is sent",
  dismissCredentialHintFor:
    "stores the credentials hint's dismissed row id in state.json; nothing is sent",
  // Workflow authoring (#361): a definition is a file in <data dir>/workflows,
  // not a database row, and none of these sends anything.
  createWorkflow: "writes one workflow file; the database is untouched",
  saveWorkflowDefinition:
    "rewrites one workflow file; the database is untouched",
  addStepToWorkflow:
    "reads one recorded call and appends it to a workflow file; nothing is sent",
};

const ACTIONS_DIR = "app/actions";

const actionFiles = readdirSync(ACTIONS_DIR)
  .filter((name) => name.endsWith(".ts"))
  .filter((name) =>
    /^\s*["']use server["'];/m.test(
      readFileSync(join(ACTIONS_DIR, name), "utf8"),
    ),
  )
  .sort();

type ServerAction = () => Promise<unknown>;

function isServerAction(value: unknown): value is ServerAction {
  return typeof value === "function";
}

const exported = (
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

const gated = exported.filter(({ name }) => !(name in ALLOWED));

/** The refusal's fixed words, from lib/mode-copy.ts snapshotRefusal. */
const SNAPSHOT_REFUSAL =
  /^\S.* is off in the sandbox snapshot: PayPal Emulator is showing your last-synced sandbox data and makes no PayPal calls and no changes to it\. Click Go back online first\.$/;

/**
 * The sentence a result carries, whichever shape the action answers in:
 * `error` on an ActionResult, a SandboxResult, a JourneyRunResult or a
 * TunnelState, `lastError` on a PollerState.
 */
function refusalOf(result: unknown): unknown {
  if (typeof result !== "object" || result === null) return result;
  const fields = result as { error?: unknown; lastError?: unknown };
  return fields.error ?? fields.lastError;
}

const fetchSpy = vi.spyOn(globalThis, "fetch");

beforeAll(async () => {
  const { sandboxSnapshotActive } = await import("@/lib/state-store");
  // The precondition every case below rests on: without it each one would
  // pass or fail for a reason that has nothing to do with the snapshot.
  expect(sandboxSnapshotActive()).toBe(true);
});

afterAll(() => {
  fetchSpy.mockRestore();
});

describe("the snapshot's action enumeration", () => {
  it("finds the actions to check", () => {
    const byName = new Map(exported.map(({ name, file }) => [name, file]));
    expect(byName.get("syncAll")).toBe("sync.ts");
    expect(byName.get("enterSandboxSnapshot")).toBe("sync.ts");
    expect(gated.length).toBeGreaterThan(50);
  });

  it("has no allowed entry naming something that is not a Server Action", () => {
    const names = new Set(exported.map(({ name }) => name));
    expect(Object.keys(ALLOWED).filter((name) => !names.has(name))).toEqual([]);
  });
});

describe.each(gated)("$name ($file) in the sandbox snapshot", ({ action }) => {
  it("refuses with the sentence naming the snapshot, and calls nothing", async () => {
    fetchSpy.mockClear();
    const result = await action();
    expect(refusalOf(result)).toMatch(SNAPSHOT_REFUSAL);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
