/**
 * The readiness probe (#1258), against a real temporary data directory.
 *
 * @route /api/paypal-emulator/ready
 *
 * Ready means a request made now sees the store: the database is open and,
 * offline, the samples are loaded. It is answered without a network call,
 * so `fetch` throws for the whole file, and a data directory that cannot be
 * created answers 503 with the cause.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loopbackRequest } from "../support/loopback-request";
import { tempDataDir } from "../support/temp-data-dir";

const dir = tempDataDir("ready-route", {
  environment: "offline",
  noForwardUrl: true,
});

const fetchMock = vi.fn(async () => {
  throw new Error("the readiness probe makes no network calls");
});
vi.stubGlobal("fetch", fetchMock);

afterEach(() => {
  vi.unstubAllEnvs();
});

async function get(headers: Record<string, string> = {}): Promise<Response> {
  const { GET } = await import("@/app/api/paypal-emulator/ready/route");
  return GET(loopbackRequest("/api/paypal-emulator/ready", "GET", { headers }));
}

describe("GET /api/paypal-emulator/ready", () => {
  it("answers ready once the samples are loaded, without a network call", async () => {
    const res = await get();

    expect(res.status).toBe(200);
    // The data directory it serves, so a harness can tell its own server
    // from another one on the same port.
    expect(await res.json()).toEqual({
      ready: true,
      mode: "offline",
      dataDir: dir,
    });
    const { hasAnyPayments } = await import("@/lib/sync-store");
    expect(await hasAnyPayments()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 503 naming the cause when the data directory cannot be created", async () => {
    // A file where the directory's parent should be: mkdir fails with
    // ENOTDIR, the way an unwritable or mistyped data dir does.
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "");
    vi.stubEnv("PAYPAL_EMULATOR_DATA_DIR", join(blocker, "data"));

    const res = await get();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      name: "PAYPAL_EMULATOR_NOT_READY",
      message: expect.stringMatching(
        /^PayPal Emulator is not ready: its database did not open or load \(.*ENOTDIR.*\)\. Check that the data directory exists and is writable/,
      ),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a tunneled Host", async () => {
    const { GET } = await import("@/app/api/paypal-emulator/ready/route");
    const res = await GET(
      new Request("http://127.0.0.1:2999/api/paypal-emulator/ready", {
        headers: { host: "friendly-turtle-runs.trycloudflare.com" },
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
    });
  });
});
