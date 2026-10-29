/**
 * The sandbox snapshot (#292): a sandbox app's last-synced rows, shown with
 * no network calls and no writes.
 *
 * Every Server Action's refusal is enumerated in snapshot-action-gate.test.ts.
 * This file holds the rest of the contract, asserted on what a developer (or
 * the next sync) would observe:
 *
 *   - when the state is on at all: only with a profile to show and no
 *     PAYPAL_EMULATOR_OFFLINE pin, and always on that profile's own file;
 *   - the network fence in PayPal Emulator's PayPal client, which refuses before a
 *     request exists;
 *   - Health, which runs only the checks that need no PayPal call and sends
 *     a sync it suggests through Go back online first;
 *   - the issue's file criterion: no sample row and no emulator record
 *     reaches `sandbox.<id>.db`, asserted on that file the way
 *     per-profile-db.test.ts asserts it;
 *   - the transitions: entering is refused with nothing synced, and leaving
 *     is one action that syncs nothing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { withRowKey } from "@/lib/payment-key";
import type { DbEnv } from "@/lib/state-store";

const dir = tempDataDir("sandbox-snapshot", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const SANDBOX: DbEnv = { sandbox: TEST_PROFILE_ID };
const stateFile = join(dir, "state.json");

/** The data source as it is on disk, which is what every reader resolves. */
function storedDataSource(): unknown {
  return (
    JSON.parse(readFileSync(stateFile, "utf8")) as { dataSource: unknown }
  ).dataSource;
}

/** Point state.json at a data source, as a switch would. */
async function setSource(value: "real" | "snapshot"): Promise<void> {
  const { setDataSource } = await import("@/lib/state-store");
  await setDataSource(value);
}

/** The one reporting row "the last sync" left in the sandbox app's file. */
const SYNCED = withRowKey({
  kind: "transaction",
  transactionId: "SYNCED-1",
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 10,
  currency: "USD",
  customer: "buyer@example.com",
  createdAt: "2026-02-01T10:00:00Z",
  updatedAt: "2026-02-01T10:00:00Z",
});

/** What the sandbox app's own file holds, read from that file. */
async function sandboxPaymentIds(): Promise<string[]> {
  const { withDbEnv } = await import("@/lib/db");
  const store = await import("@/lib/sync-store");
  const rows = await withDbEnv(SANDBOX, () => store.getSyncedPayments());
  return rows.map((p) => p.id).sort();
}

const fetchSpy = vi.spyOn(globalThis, "fetch");

afterEach(async () => {
  delete process.env.PAYPAL_EMULATOR_OFFLINE;
  fetchSpy.mockClear();
});

describe("when the snapshot is on", () => {
  it("is on only for the snapshot data source, and reads the profile's own file", async () => {
    const { sandboxSnapshotActive, resolveDbEnv } =
      await import("@/lib/state-store");

    await setSource("real");
    expect(sandboxSnapshotActive()).toBe(false);

    await setSource("snapshot");
    expect(sandboxSnapshotActive()).toBe(true);
    // Not a third file: the snapshot is the sandbox app's last-synced rows.
    expect(resolveDbEnv()).toEqual(SANDBOX);
  });

  it("is off under PAYPAL_EMULATOR_OFFLINE=1, which pins the emulator whatever is stored", async () => {
    const { sandboxSnapshotActive, resolveDbEnv } =
      await import("@/lib/state-store");
    await setSource("snapshot");
    process.env.PAYPAL_EMULATOR_OFFLINE = "1";
    expect(sandboxSnapshotActive()).toBe(false);
    expect(resolveDbEnv()).toBe("offline");
  });

  it("is off with no stored profile, because there is no sandbox file to show", async () => {
    const { sandboxSnapshotActive, resolveDbEnv } =
      await import("@/lib/state-store");
    await setSource("snapshot");
    const before = readFileSync(stateFile, "utf8");
    const state = JSON.parse(before) as { config: Record<string, string> };
    writeFileSync(
      stateFile,
      JSON.stringify({
        ...state,
        config: { ...state.config, credential_profiles: "[]" },
      }),
      { mode: 0o600 },
    );
    try {
      expect(sandboxSnapshotActive()).toBe(false);
      expect(resolveDbEnv()).toBe("offline");
    } finally {
      writeFileSync(stateFile, before, { mode: 0o600 });
    }
  });
});

describe("the network fence", () => {
  it("refuses a PayPal request before it is sent, naming the snapshot", async () => {
    await setSource("snapshot");
    const { paypalRequest } = await import("@/lib/paypal-http");
    await expect(paypalRequest("/v1/billing/plans")).rejects.toThrow(
      /^Calling PayPal is off in the sandbox snapshot: .* Click Go back online first\.$/,
    );
    // An explicit base is no way around it: the credential proof passes one.
    await expect(
      paypalRequest("/v1/oauth2/token", {
        method: "POST",
        baseUrl: "https://api-m.sandbox.paypal.com",
      }),
    ).rejects.toThrow(/sandbox snapshot/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("records nothing on API Requests for a write it refused (#1239)", async () => {
    await setSource("snapshot");
    const { paypalRequest } = await import("@/lib/paypal-http");
    const { countApiLogs } = await import("@/lib/api-log-store");
    const before = await countApiLogs();
    await expect(
      paypalRequest("/v2/checkout/orders", { method: "POST", jsonBody: {} }),
    ).rejects.toThrow(/sandbox snapshot/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await countApiLogs()).toBe(before);
  });
});

describe("Health in the snapshot", () => {
  it("runs no token check, and sends an endpoint sync through Go back online", async () => {
    // Endpoints never synced for this app, which `enterSandboxSnapshot`
    // allows (it asks only whether anything synced). The check's way forward
    // is a sync, and Sync is exactly what the snapshot refuses, so it names
    // the step before it.
    await setSource("snapshot");
    const { getHealthChecks } = await import("@/lib/paypal");
    const checks = await getHealthChecks();

    expect(checks.map((c) => c.id)).not.toContain("api-auth");
    expect(checks.find((c) => c.id === "webhook-endpoints")?.detail).toBe(
      "Click Go back online, then Sync sandbox data to check your registered endpoints.",
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Boundary: online, the same check keeps its one-step sentence. The
    // token exchange is answered here so nothing reaches the network, and
    // the call count proves that answer was used rather than left queued.
    await setSource("real");
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: "t", expires_in: 3600 })),
    );
    const online = await getHealthChecks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(online.find((c) => c.id === "webhook-endpoints")?.detail).toBe(
      "Click Sync in the header to check your registered endpoints.",
    );
  });
});

describe("the snapshot's file", () => {
  beforeAll(async () => {
    const { withDbEnv } = await import("@/lib/db");
    const store = await import("@/lib/sync-store");
    // "The last sync": one reporting row and a stamped sync_meta, written
    // while PayPal Emulator was on the sandbox.
    await setSource("real");
    await withDbEnv(SANDBOX, async () => {
      await store.replacePayments([SYNCED], "reporting", ["reporting"]);
      await store.setSyncMeta("transactions", 1);
    });
  });

  it("takes no sample row from a reload, a seed or the emulator", async () => {
    await setSource("snapshot");
    const before = await sandboxPaymentIds();
    expect(before).toEqual([SYNCED.id]);

    const { reloadSamples } = await import("@/app/actions/sync");
    expect(await reloadSamples()).toMatchObject({ success: false });

    // The one writer, refused on its own, so a caller that forgets the mode
    // gate still cannot pour samples into this file.
    const { seedOfflineData, ensureOfflineSeed } =
      await import("@/lib/emulator/seed");
    await expect(seedOfflineData("manual")).rejects.toThrow(/sandbox snapshot/);
    await ensureOfflineSeed();

    // An emulator create, as a developer's app would send it.
    const route = await import("@/app/api/mock/[...path]/route");
    const created = await route.POST(
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: "USD", value: "5.00" } }],
        }),
      }),
    );
    expect(created.status).toBe(409);
    // The offline gate answers through respond() too (#852).
    expect(created.headers.get("paypal-debug-id")).toMatch(/^mock-/);
    expect(await created.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED",
      message: expect.stringMatching(
        /^The local emulator is off in the sandbox snapshot/,
      ),
    });

    expect(await sandboxPaymentIds()).toEqual(before);
  });

  it("takes no row from the recording proxy, which forwards nothing", async () => {
    await setSource("snapshot");
    const proxy = await import("@/app/api/paypal/[...path]/route");
    const res = await proxy.POST(
      loopbackRequest("/api/paypal/v2/checkout/orders", "POST", {
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_SANDBOX_SNAPSHOT",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const { withDbEnv } = await import("@/lib/db");
    const { getApiLogs } = await import("@/lib/api-log-store");
    expect(await withDbEnv(SANDBOX, () => getApiLogs(10))).toEqual([]);
  });
});

describe("entering and leaving", () => {
  it("refuses to open a snapshot of an app with nothing synced", async () => {
    await setSource("real");
    const { setActiveCredentialProfile } =
      await import("@/lib/credential-profiles");
    const { SECOND_PROFILE_ID } = await import("../support/temp-data-dir");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      config: Record<string, string>;
    };
    const profiles = JSON.parse(state.config.credential_profiles ?? "[]") as {
      id: string;
    }[];
    // A second app that has never synced, made the active one.
    const seconded = [
      ...profiles,
      { ...profiles[0], id: SECOND_PROFILE_ID, label: "Never synced" },
    ];
    writeFileSync(
      stateFile,
      JSON.stringify({
        ...state,
        config: {
          ...state.config,
          credential_profiles: JSON.stringify(seconded),
        },
      }),
      { mode: 0o600 },
    );
    await setActiveCredentialProfile(SECOND_PROFILE_ID);

    const { enterSandboxSnapshot } = await import("@/app/actions/sync");
    const result = await enterSandboxSnapshot();
    expect(result).toMatchObject({
      success: false,
      error: expect.stringMatching(
        /^Nothing has been synced for this sandbox app yet/,
      ),
    });
    expect(storedDataSource()).toBe("real");

    await setActiveCredentialProfile(TEST_PROFILE_ID);
  });

  it("opens on a synced app, and leaving is one action that syncs nothing", async () => {
    await setSource("real");
    const { enterSandboxSnapshot, switchToSandbox } =
      await import("@/app/actions/sync");
    const { getSyncRuns } = await import("@/lib/sync-store");
    const { withDbEnv } = await import("@/lib/db");
    const runsBefore = (await withDbEnv(SANDBOX, () => getSyncRuns())).length;

    expect(await enterSandboxSnapshot()).toEqual({ success: true });
    expect(storedDataSource()).toBe("snapshot");

    expect(await switchToSandbox()).toEqual({ success: true });
    expect(storedDataSource()).toBe("real");

    // Nothing was fetched and no sync ran: the rows are the snapshot's.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await withDbEnv(SANDBOX, () => getSyncRuns())).length).toBe(
      runsBefore,
    );
    expect(await sandboxPaymentIds()).toEqual([SYNCED.id]);
  });
});
