/**
 * The debugging session export's Server Action (app/actions/debug-session.ts,
 * #360) against a real throwaway database.
 *
 * What only the action can prove: it is a local-control surface (refused off
 * loopback and cross-origin, like the diagnostic bundle), it exports the same
 * journey the page resolves, the active profile's display name reaches the
 * manifest while its secret does not, and exporting changes nothing: every
 * table and the state file read the same afterwards, and nothing reaches
 * `fetch`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  TEST_CLIENT_SECRET,
  TEST_PROFILE_LABEL,
  tempDataDir,
} from "../support/temp-data-dir";

let requestHeaders: Record<string, string> = { host: "127.0.0.1:2999" };
vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
}));

const dataDir = tempDataDir("debug-session-action", {
  environment: "offline",
  credentials: true,
  noForwardUrl: true,
});

/* Deferred, not static: tempDataDir() has to point PAYPAL_EMULATOR_DATA_DIR at this
   file's throwaway copy before any store module reads it, the shape every
   store test in tests/unit uses. */
const { exportDebugSession } = await import("@/app/actions/debug-session");
const { addApiLog } = await import("@/lib/api-log-store");
const { addEvent } = await import("@/lib/webhook-store");
const { getDb } = await import("@/lib/db");

const ORDER_ID = "8XJ4517413602293K";
const CAPTURE_ID = "3C679366HH908993F";
const TOKEN = "A21AAFakeTokenForTheDebugSessionActionTest00099";

beforeAll(async () => {
  await addApiLog({
    id: "log-create",
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 120,
    target: "emulator",
    requestHeaders: { authorization: `Bearer ${TOKEN}` },
    requestBody: JSON.stringify({ intent: "CAPTURE" }),
    responseBody: JSON.stringify({ id: ORDER_ID, status: "CREATED" }),
    resourceRefs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    createdAt: "2026-09-16T09:00:01.000Z",
  });
  await addApiLog({
    id: "log-capture",
    method: "POST",
    path: `/v2/checkout/orders/${ORDER_ID}/capture`,
    status: 201,
    durationMs: 140,
    target: "emulator",
    requestHeaders: { authorization: `Bearer ${TOKEN}` },
    requestBody: "",
    responseBody: JSON.stringify({
      id: ORDER_ID,
      status: "COMPLETED",
      purchase_units: [
        { payments: { captures: [{ id: CAPTURE_ID, status: "COMPLETED" }] } },
      ],
    }),
    resourceRefs: [
      { id: ORDER_ID, kind: "order", source: "path" },
      { id: CAPTURE_ID, kind: "capture", source: "response" },
    ],
    createdAt: "2026-09-16T09:00:03.000Z",
  });
  await addEvent({
    id: "WH-CAPTURE",
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-09-16T09:00:05.000Z",
    headers: { "paypal-transmission-id": "WH-CAPTURE" },
    rawBody: JSON.stringify({
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: CAPTURE_ID },
    }),
    forwarded: false,
    attempts: [],
    verification: "paypal-emulator-signed",
    origin: "local",
    resourceId: CAPTURE_ID,
  });
});

afterEach(() => {
  requestHeaders = { host: "127.0.0.1:2999" };
  vi.unstubAllGlobals();
});

/** Every row of every table, plus the state file: what "unchanged" means. */
async function snapshot(): Promise<string> {
  const db = await getDb();
  const tables = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  const hash = createHash("sha256");
  for (const row of tables.rows) {
    const name = String(row.name);
    const rows = await db.execute(`SELECT * FROM "${name}" ORDER BY rowid`);
    hash.update(name).update(JSON.stringify(rows.rows));
  }
  hash.update(readFileSync(join(dataDir, "state.json")));
  return hash.digest("hex");
}

describe("exportDebugSession", () => {
  it("exports the order's journey without changing PayPal Emulator or calling out", async () => {
    const fetchTrap = vi.fn(async () => {
      throw new Error("the export reached fetch");
    });
    vi.stubGlobal("fetch", fetchTrap);
    const before = await snapshot();

    const result = await exportDebugSession({
      journeyId: ORDER_ID,
      notes: "Capture answered 201 but the order page says pending.",
      exclude: [],
    });

    expect(result.error).toBeUndefined();
    const session = result.session;
    expect(session?.fileName).toMatch(/^paypal-emulator-session-.*\.zip$/);
    expect(session?.manifest.records.map((r) => r.key)).toEqual(
      expect.arrayContaining([
        "request:log-create",
        "request:log-capture",
        "webhook:WH-CAPTURE",
      ]),
    );
    expect(session?.manifest.paypalEmulator.profile).toBe(TEST_PROFILE_LABEL);

    const zip = Buffer.from(session?.base64 ?? "", "base64").toString("latin1");
    expect(zip).toContain("manifest.json");
    expect(zip).not.toContain(TOKEN);
    expect(zip).not.toContain(TEST_CLIENT_SECRET);

    expect(fetchTrap).not.toHaveBeenCalled();
    expect(await snapshot()).toBe(before);
  });

  it("answers an id nothing recorded with a sentence, not an empty archive", async () => {
    const result = await exportDebugSession({
      journeyId: "NO-SUCH-ORDER",
      notes: "",
      exclude: [],
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/nothing to export/);
  });

  it("refuses a selection it cannot bound", async () => {
    const result = await exportDebugSession({
      journeyId: ORDER_ID,
      notes: "",
      exclude: Array.from({ length: 301 }, (_, i) => `request:${i}`),
    });
    expect(result.success).toBe(false);
  });

  it("refuses a request addressed to anything but this machine", async () => {
    requestHeaders = { host: "paypal-emulator.internal.example.com" };
    await expect(
      exportDebugSession({ journeyId: ORDER_ID, notes: "", exclude: [] }),
    ).rejects.toThrow(/localhost/);
  });

  it("refuses a drive-by page's cross-origin request", async () => {
    requestHeaders = {
      host: "127.0.0.1:2999",
      origin: "https://evil.example.com",
    };
    await expect(
      exportDebugSession({ journeyId: ORDER_ID, notes: "", exclude: [] }),
    ).rejects.toThrow(/cross-origin/);
  });
});
