/**
 * The reset control route on a sandbox profile, and the file rules around
 * the reset's backups (#1258), against a real temporary data directory with
 * two stored profiles.
 *
 * @route /api/paypal-emulator/reset
 *
 * A sandbox reset empties the active profile's file and nothing else: not
 * the offline file, not the other profile's file, not anyone else's backups.
 * It never seeds. The snapshot refuses it. A deleted profile's leftover
 * file is swept and named, and deleting a profile with its data takes that
 * profile's backups with it. The offline half is reset-route.test.ts.
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as ResetRoute from "@/app/api/paypal-emulator/reset/route";
import type { DbEnv } from "@/lib/state-store";
import { snapshotRefusal } from "@/lib/mode-copy";
import { nowIso } from "@/lib/now";
import { loopbackRequest } from "../support/loopback-request";
import {
  SECOND_PROFILE_ID,
  sandboxDbFile,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const dir = tempDataDir("reset-route-sandbox", {
  environment: "sandbox",
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    throw new Error("reset-route-sandbox.test.ts makes no network calls");
  }),
);

const ACTIVE: DbEnv = { sandbox: TEST_PROFILE_ID };
const OTHER: DbEnv = { sandbox: SECOND_PROFILE_ID };

/** A backup name an earlier reset could have written, for `file`. */
function oldBackup(file: string): string {
  return `${file}.20260101T000000.000Z.bak`;
}

let route: typeof ResetRoute;

beforeAll(async () => {
  route = await import("@/app/api/paypal-emulator/reset/route");
});

afterEach(async () => {
  const { setDataSource } = await import("@/lib/state-store");
  await setDataSource("real");
});

function post(query = ""): Promise<Response> {
  return route.POST(
    loopbackRequest(`/api/paypal-emulator/reset${query}`, "POST"),
  );
}

/** One received delivery in `env`'s file. */
async function storeDelivery(env: DbEnv, id: string): Promise<void> {
  const { withDbEnv } = await import("@/lib/db");
  const { addEvent } = await import("@/lib/webhook-store");
  await withDbEnv(env, () =>
    addEvent({
      id,
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      receivedAt: nowIso(),
      headers: { "paypal-transmission-id": id },
      rawBody: JSON.stringify({
        id,
        event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      }),
      forwarded: false,
      attempts: [],
      verification: "verified",
      origin: "tunnel",
      processed: false,
    }),
  );
}

async function deliveries(env: DbEnv, id: string): Promise<number> {
  const { getDbForEnv } = await import("@/lib/db");
  const db = await getDbForEnv(env);
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM webhook_events WHERE id = ?`,
    args: [id],
  });
  return Number(result.rows[0]?.n);
}

function backupsOf(file: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith(`${file}.`) && name.endsWith(".bak"))
    .sort();
}

describe("a reset on a sandbox profile", () => {
  it.each([
    ["no seed", ""],
    ["seed=samples", "?seed=samples"],
    ["seed=none", "?seed=none"],
  ])(
    "empties only the active profile's file and never seeds, with %s",
    async (_name, query) => {
      await storeDelivery(ACTIVE, "WH-SB-ACTIVE");
      await storeDelivery(OTHER, "WH-SB-OTHER");
      await storeDelivery("offline", "WH-SB-OFFLINE");
      const otherBackup = oldBackup(sandboxDbFile(SECOND_PROFILE_ID));
      const offlineBackup = oldBackup("offline.db");
      writeFileSync(join(dir, otherBackup), "another profile's copy");
      writeFileSync(join(dir, offlineBackup), "the offline copy");

      const res = await post(query);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        environment: "sandbox",
        profileId: TEST_PROFILE_ID,
        seeded: false,
        backup: expect.stringMatching(
          /^sandbox\.test\.db\.\d{8}T\d{6}\.\d{3}Z\.bak$/,
        ),
        removedFiles: [],
      });
      expect(await deliveries(ACTIVE, "WH-SB-ACTIVE")).toBe(0);
      const { withDbEnv } = await import("@/lib/db");
      const { hasAnyPayments } = await import("@/lib/sync-store");
      expect(await withDbEnv(ACTIVE, () => hasAnyPayments())).toBe(false);
      expect(await deliveries(OTHER, "WH-SB-OTHER")).toBeGreaterThan(0);
      expect(await deliveries("offline", "WH-SB-OFFLINE")).toBeGreaterThan(0);
      expect(backupsOf(sandboxDbFile(SECOND_PROFILE_ID))).toEqual([
        otherBackup,
      ]);
      expect(backupsOf("offline.db")).toEqual([offlineBackup]);
      expect(
        backupsOf(sandboxDbFile(TEST_PROFILE_ID)).length,
      ).toBeLessThanOrEqual(2);
    },
  );
});

describe("the sandbox snapshot", () => {
  it("refuses the reset with a 409 and deletes nothing", async () => {
    await storeDelivery(ACTIVE, "WH-SB-SNAPSHOT");
    const before = backupsOf(sandboxDbFile(TEST_PROFILE_ID));
    const { setDataSource } = await import("@/lib/state-store");
    await setDataSource("snapshot");

    const res = await post();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      name: "PAYPAL_EMULATOR_RESET_REFUSED",
      message: snapshotRefusal("Resetting PayPal Emulator's data"),
    });
    expect(await deliveries(ACTIVE, "WH-SB-SNAPSHOT")).toBe(1);
    expect(backupsOf(sandboxDbFile(TEST_PROFILE_ID))).toEqual(before);
  });

  it("refuses MCP reset_data with the same sentence, as an error", async () => {
    const { setDataSource } = await import("@/lib/state-store");
    await setDataSource("snapshot");
    const { handleMessage } = await import("@/lib/mcp/server");
    const { TOOLS } = await import("@/lib/mcp/tools");

    const res = await handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reset_data", arguments: { seed: "none" } },
      },
      TOOLS,
    );

    expect(res?.result).toEqual({
      content: [
        {
          type: "text",
          text: snapshotRefusal("Resetting PayPal Emulator's data"),
        },
      ],
      isError: true,
    });
    expect(await deliveries(ACTIVE, "WH-SB-SNAPSHOT")).toBe(1);
  });
});

describe("files the reset does not own", () => {
  it("sweeps and names a deleted profile's file, with its backups", async () => {
    const orphan = sandboxDbFile("deleted-one");
    writeFileSync(join(dir, orphan), "rows of a profile that was deleted");
    writeFileSync(join(dir, oldBackup(orphan)), "and its copy");
    const { listOrphanedEnvDbs } = await import("@/lib/db");
    // A backup is never an orphan in its own right: it goes with its file.
    expect(listOrphanedEnvDbs().files).toEqual([orphan]);

    const res = await post();

    expect(await res.json()).toMatchObject({ removedFiles: [orphan] });
    expect(existsSync(join(dir, orphan))).toBe(false);
    expect(existsSync(join(dir, oldBackup(orphan)))).toBe(false);
  });

  it("deletes a profile's backups when its data is deleted, and no one else's", async () => {
    const otherFile = sandboxDbFile(SECOND_PROFILE_ID);
    writeFileSync(join(dir, oldBackup(otherFile)), "another profile's copy");
    await storeDelivery(ACTIVE, "WH-SB-KEEP-COPY");
    await post();
    const activeBackups = backupsOf(sandboxDbFile(TEST_PROFILE_ID));
    expect(activeBackups.length).toBeGreaterThan(0);

    const { deleteProfileDb } = await import("@/lib/db");
    await deleteProfileDb(SECOND_PROFILE_ID);

    expect(backupsOf(otherFile)).toEqual([]);
    expect(existsSync(join(dir, otherFile))).toBe(false);
    expect(backupsOf(sandboxDbFile(TEST_PROFILE_ID))).toEqual(activeBackups);
  });
});
