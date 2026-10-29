/**
 * The reset control route and the MCP `reset_data` tool (#1258), offline,
 * against a real temporary data directory.
 *
 * @route /api/paypal-emulator/reset
 *
 * What a test harness or an agent observes: a reset deletes the rows it
 * names and nothing it does not; it saves a copy first, keeps the two newest
 * and never copies an empty store; `seed=none` keeps the offline store empty
 * through every self-heal until a plain reset or "Reload samples"; and a bad
 * seed, a page on another origin, or a backup that cannot be written each
 * delete nothing. The sandbox half is reset-route-sandbox.test.ts.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as ResetRoute from "@/app/api/paypal-emulator/reset/route";
import { RESET_SEED_REFUSAL } from "@/lib/data-reset";
import { nowIso } from "@/lib/now";
import { loopbackRequest } from "../support/loopback-request";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const dir = tempDataDir("reset-route", {
  environment: "offline",
  noForwardUrl: true,
});

// Nothing here may leave the machine: the reset, the reseed and the
// emulator request below are all local.
vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    throw new Error("reset-route.test.ts makes no network calls");
  }),
);

/** `offline.db.<UTC stamp to the millisecond>[-<n>].bak`. */
const BACKUP_NAME = /^offline\.db\.\d{8}T\d{6}\.\d{3}Z(?:-\d+)?\.bak$/;

let route: typeof ResetRoute;

beforeAll(async () => {
  // Deferred, as every store-backed unit file here imports: the data dir has
  // to be in place first (tempDataDir).
  route = await import("@/app/api/paypal-emulator/reset/route");
  const { ensureOfflineSeed } = await import("@/lib/emulator/seed");
  await ensureOfflineSeed();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function post(
  query = "",
  headers: Record<string, string> = {},
): Promise<Response> {
  return route.POST(
    loopbackRequest(`/api/paypal-emulator/reset${query}`, "POST", { headers }),
  );
}

/** A delivery and a recorded request, so "it was deleted" is about known rows. */
async function storeRows(id: string): Promise<void> {
  const { addEvent } = await import("@/lib/webhook-store");
  const { addApiLog } = await import("@/lib/api-log-store");
  await addEvent({
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: nowIso(),
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({
      id,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: { id: `CAP-${id}`, status: "COMPLETED" },
    }),
    forwarded: false,
    attempts: [],
    verification: "verified",
    origin: "tunnel",
    processed: false,
  });
  await addApiLog({
    id: `REQ-${id}`,
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 12,
    target: "emulator",
    requestHeaders: { "content-type": "application/json" },
    requestBody: "{}",
    responseBody: "{}",
    createdAt: nowIso(),
  });
}

/** How many rows of `table` have this id, in the current database. */
async function count(table: string, id: string): Promise<number> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`,
    args: [id],
  });
  return Number(result.rows[0]?.n);
}

/** The same count, read from a database file on disk by a fresh client. */
async function countInFile(file: string, id: string): Promise<number> {
  const client = createClient({ url: `file:${file}` });
  try {
    const result = await client.execute({
      sql: `SELECT COUNT(*) AS n FROM webhook_events WHERE id = ?`,
      args: [id],
    });
    return Number(result.rows[0]?.n);
  } finally {
    client.close();
  }
}

async function hasPayments(): Promise<boolean> {
  const { hasAnyPayments } = await import("@/lib/sync-store");
  return hasAnyPayments();
}

function backups(): string[] {
  return readdirSync(dir)
    .filter((name) => BACKUP_NAME.test(name))
    .sort();
}

describe("a plain reset", () => {
  it("deletes the rows, reloads the samples and saves a copy holding them", async () => {
    await storeRows("WH-RESET-HAPPY");

    const res = await post();

    expect(res.status).toBe(200);
    const report = (await res.json()) as { backup: string };
    expect(report).toEqual({
      environment: "offline",
      seeded: true,
      backup: expect.stringMatching(BACKUP_NAME),
      removedFiles: [],
    });
    expect(await count("webhook_events", "WH-RESET-HAPPY")).toBe(0);
    expect(await count("api_logs", "REQ-WH-RESET-HAPPY")).toBe(0);
    expect(await hasPayments()).toBe(true);
    // The copy is a database a developer can restore, holding what went.
    expect(await countInFile(join(dir, report.backup), "WH-RESET-HAPPY")).toBe(
      1,
    );
  });
});

describe("seed=none", () => {
  it("keeps the offline store empty until a plain reset or Reload samples", async () => {
    const res = await post("?seed=none");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      environment: "offline",
      seeded: false,
    });
    expect(await hasPayments()).toBe(false);

    // An emulator request runs the self-heal first; so does every dashboard
    // render (app/dashboard/layout.tsx), through the same function.
    const { GET } = await import("@/app/api/mock/[...path]/route");
    await GET(loopbackRequest("/api/mock/v1/catalogs/products"));
    const { ensureOfflineSeed, offlineSeedDeclined } =
      await import("@/lib/emulator/seed");
    await ensureOfflineSeed();
    expect(await hasPayments()).toBe(false);

    // A restart: the boot seeds through instrumentation.ts, and the choice it
    // reads is in the file itself, not in this process.
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("CI", "1");
    const { register } = await import("@/instrumentation");
    await register();
    vi.unstubAllEnvs();
    expect(await hasPayments()).toBe(false);
    const client = createClient({ url: `file:${join(dir, "offline.db")}` });
    try {
      const marker = await client.execute(
        `SELECT 1 FROM paypal_emulator_config WHERE key = 'offline_seed_declined'`,
      );
      expect(marker.rows).toHaveLength(1);
    } finally {
      client.close();
    }

    // "Reload samples" brings them back and ends the choice.
    const { reloadSamples } = await import("@/app/actions/sync");
    await expect(reloadSamples()).resolves.toEqual({ success: true });
    expect(await hasPayments()).toBe(true);
    expect(await offlineSeedDeclined()).toBe(false);

    // So does a plain reset after another seed=none.
    await post("?seed=none");
    const plain = await post();
    expect(await plain.json()).toMatchObject({ seeded: true });
    expect(await hasPayments()).toBe(true);
    expect(await offlineSeedDeclined()).toBe(false);
  });
});

describe("backups", () => {
  it("keeps exactly the two newest copies of the file", async () => {
    const written: string[] = [];
    for (const id of ["WH-ROTATE-1", "WH-ROTATE-2", "WH-ROTATE-3"]) {
      await storeRows(id);
      const report = (await (await post()).json()) as { backup: string };
      written.push(report.backup);
    }

    expect(new Set(written).size).toBe(3);
    expect(backups()).toEqual(written.slice(1));
  });

  it("writes no copy of a store that holds nothing, so the last copy stays", async () => {
    await post("?seed=none");
    const before = backups();

    const res = await post("?seed=none");

    expect(await res.json()).toMatchObject({ backup: null });
    expect(backups()).toEqual(before);
    await post();
  });

  it("never replaces a copy when the clock repeats a stamp, and keeps the two newest", async () => {
    // The frozen e2e evidence clock and the test clock both pin Date. Pinned
    // after the real-time copies earlier cases wrote, so these three are the
    // newest and the rotation keeps two of them.
    vi.useFakeTimers({
      now: new Date("2099-01-01T00:00:00.000Z"),
      toFake: ["Date"],
    });
    const written: string[] = [];
    for (const id of ["WH-SAME-1", "WH-SAME-2", "WH-SAME-3"]) {
      await storeRows(id);
      const report = (await (await post()).json()) as { backup: string };
      written.push(report.backup);
    }

    expect(written).toEqual([
      "offline.db.20990101T000000.000Z.bak",
      "offline.db.20990101T000000.000Z-1.bak",
      "offline.db.20990101T000000.000Z-2.bak",
    ]);
    // The two newest by stamp and then by copy number, not by string order.
    expect(new Set(backups())).toEqual(new Set(written.slice(1)));
    expect(await countInFile(join(dir, written[2] ?? ""), "WH-SAME-3")).toBe(1);
    // Copies dated 2099 would outrank every later case's real-time copy.
    for (const name of backups()) rmSync(join(dir, name));
  });

  it("sweeps the temporary file a crashed backup left, whatever its stamp", async () => {
    const leftover = join(dir, "offline.db.20200101T000000.000Z.bak.tmp");
    writeFileSync(leftover, "half a copy");
    await storeRows("WH-RESET-LEFTOVER");

    const res = await post();

    expect(res.status).toBe(200);
    expect(existsSync(leftover)).toBe(false);
  });

  it("records seed=none in the same reset that empties the store", async () => {
    // The core alone, without the action's reseed: the choice is in place
    // when the deletes commit, so no ensureOfflineSeed() can land between
    // the two and refill the store.
    await storeRows("WH-RESET-ATOMIC");
    const { resetAllPayPalEmulatorData } = await import("@/lib/sync-store");
    const { offlineSeedDeclined, ensureOfflineSeed } =
      await import("@/lib/emulator/seed");

    await resetAllPayPalEmulatorData({ seed: "none" });

    expect(await offlineSeedDeclined()).toBe(true);
    await ensureOfflineSeed();
    expect(await hasPayments()).toBe(false);
    await post();
    expect(await offlineSeedDeclined()).toBe(false);
  });

  it("copies rows still in the write-ahead log (#868)", async () => {
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    // Start from an empty log, so the row below is in the sidecar only.
    await db.execute(`PRAGMA wal_checkpoint(TRUNCATE)`);
    await storeRows("WH-RESET-WAL");
    const file = join(dir, "offline.db");
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    // The trap the backup avoids: a copy of the .db file alone misses it.
    const fileOnly = join(dir, "file-only-copy.db");
    copyFileSync(file, fileOnly);
    expect(await countInFile(fileOnly, "WH-RESET-WAL")).toBe(0);

    const report = (await (await post()).json()) as { backup: string };

    expect(await countInFile(join(dir, report.backup), "WH-RESET-WAL")).toBe(1);
  });
});

describe("what it refuses, deleting nothing", () => {
  it.each([
    ["an unknown value", "?seed=bogus"],
    ["an empty value", "?seed="],
    ["the right word in the wrong case", "?seed=None"],
  ])("answers 400 for %s", async (_name, query) => {
    await storeRows("WH-RESET-BAD-SEED");
    const before = backups();

    const res = await post(query);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      name: "PAYPAL_EMULATOR_BAD_REQUEST",
      message: RESET_SEED_REFUSAL,
    });
    expect(await count("webhook_events", "WH-RESET-BAD-SEED")).toBe(1);
    expect(backups()).toEqual(before);
  });

  it("answers 403 to a page on another origin", async () => {
    await storeRows("WH-RESET-ORIGIN");

    const res = await post("", { origin: "https://evil.example.com" });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    });
    expect(await count("webhook_events", "WH-RESET-ORIGIN")).toBe(1);
  });

  it("answers 500 with the cause when the backup cannot be written", async () => {
    await storeRows("WH-RESET-NO-BACKUP");
    // A data directory that takes no new file: the open database and its
    // sidecars stay writable, the copy cannot be created.
    chmodSync(dir, 0o555);
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const res = await post();

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        name: "PAYPAL_EMULATOR_RESET_FAILED",
        message: expect.stringMatching(
          /^Reset failed: the backup of offline\.db could not be written, so nothing was deleted \(.+\)\. Check that the data directory is writable/,
        ),
      });
      expect(await count("webhook_events", "WH-RESET-NO-BACKUP")).toBe(1);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe("MCP reset_data", () => {
  async function callTool(args: Record<string, unknown>) {
    const { handleMessage } = await import("@/lib/mcp/server");
    const { TOOLS } = await import("@/lib/mcp/tools");
    const res = await handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reset_data", arguments: args },
      },
      TOOLS,
    );
    const result = res?.result as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: result.content[0]?.text ?? "", isError: result.isError };
  }

  it("empties the store with seed none and answers the route's report", async () => {
    await storeRows("WH-RESET-MCP");

    const { text, isError } = await callTool({ seed: "none" });

    expect(isError).toBeFalsy();
    expect(JSON.parse(text)).toEqual({
      success: true,
      environment: "offline",
      seeded: false,
      backup: expect.stringMatching(BACKUP_NAME),
      removedFiles: [],
    });
    expect(await hasPayments()).toBe(false);
    expect(await count("webhook_events", "WH-RESET-MCP")).toBe(0);
    await post();
  });

  it("refuses a seed outside the enum before deleting anything", async () => {
    await storeRows("WH-RESET-MCP-BAD");

    const { text, isError } = await callTool({ seed: "bogus" });

    expect(isError).toBe(true);
    expect(text).toMatch(/Invalid seed: 'bogus'/);
    expect(await count("webhook_events", "WH-RESET-MCP-BAD")).toBe(1);
  });
});
