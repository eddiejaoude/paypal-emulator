import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("sandbox-overview", { credentials: true });

const { envDbPath, withDbEnv } = await import("@/lib/db");
const { listSandboxLocalSummaries } = await import("@/lib/sandbox-overview");
const { setSyncMeta } = await import("@/lib/sync-store");
const { TEST_PROFILE_ID } = await import("../support/temp-data-dir");

const profilePath = envDbPath({ sandbox: TEST_PROFILE_ID });

afterEach(async () => {
  if (existsSync(profilePath)) {
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, async () => undefined);
  }
});

describe("sandbox local summaries", () => {
  it("reports a never-synced profile without creating its database", async () => {
    expect(existsSync(profilePath)).toBe(false);
    const summaries = await listSandboxLocalSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      databaseExists: false,
      syncMeta: [],
      counts: {
        transactions: 0,
        plans: 0,
        webhookEndpoints: 0,
        subscribers: 0,
        receivedDeliveries: 0,
        apiRequests: 0,
      },
    });
    expect(existsSync(profilePath)).toBe(false);
  });

  it("reads sync metadata once the named profile file exists", async () => {
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, () =>
      setSyncMeta("plans", 3),
    );
    const [summary] = await listSandboxLocalSummaries();
    expect(summary?.databaseExists).toBe(true);
    expect(
      summary?.syncMeta.find((meta) => meta.dataType === "plans"),
    ).toMatchObject({ recordCount: 3 });
  });
});
