/**
 * The wiring block PayPal Emulator prints once at startup (#1025).
 *
 * Asserted through the REAL boot hook where the issue's criteria are about
 * the boot (once, after the seed, never past a refusal, only in the nodejs
 * runtime, silent under PAYPAL_EMULATOR_E2E=1 and CI), and through the reader plus
 * formatter where they are about a value (the target, the port, what the
 * credentials line may contain).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type * as SeedModule from "@/lib/emulator/seed";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  TEST_PROFILE_ID,
  tempDataDir,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";

// No profile and no forward target: a fresh clone.
tempDataDir("startup-wiring", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

/** What happened during one boot, in order. */
const boot: string[] = [];

// The real seed, recorded, so "after the seed" is an order the test can see.
vi.mock("@/lib/emulator/seed", async (importOriginal) => {
  const real = await importOriginal<typeof SeedModule>();
  return {
    ...real,
    ensureOfflineSeed: async () => {
      await real.ensureOfflineSeed();
      boot.push("seed");
    },
  };
});

let info: MockInstance<typeof console.info>;

beforeEach(() => {
  boot.length = 0;
  info = vi.spyOn(console, "info").mockImplementation(() => {
    boot.push("wiring");
  });
  // Whatever the runner or the developer's shell exported must not decide
  // these cases: each one sets what it is about.
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("CI", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_ALLOW_LIVE", undefined);
  vi.stubEnv("PAYPAL_ENVIRONMENT", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function runRegister(): Promise<void> {
  const { register } = await import("@/instrumentation");
  await register();
}

async function currentBlock(): Promise<string> {
  const { formatStartupWiring, readStartupWiring } =
    await import("@/lib/startup-wiring");
  return formatStartupWiring(await readStartupWiring());
}

/** The row for `label`, without the label. */
function row(block: string, label: string): string {
  const line = block.split("\n").find((l) => l.trimStart().startsWith(label));
  if (line === undefined) throw new Error(`No "${label}" row in:\n${block}`);
  return line.slice(line.indexOf(":") + 1).trim();
}

describe("the boot", () => {
  it("prints the block once, after the seed, on a fresh clone", async () => {
    await runRegister();

    expect(boot).toEqual(["seed", "wiring"]);
    expect(info).toHaveBeenCalledTimes(1);
    const block = String(info.mock.calls[0]?.[0]);
    expect(block.split("\n")[0]).toBe(
      "[paypal-emulator] Wire your app to PayPal Emulator:",
    );
    expect(row(block, "Dashboard")).toBe("http://localhost:2999/dashboard");
    expect(row(block, "Point your app at")).toBe(
      "PAYPAL_API_BASE=http://localhost:2999/api/paypal",
    );
    expect(row(block, "Credentials")).toBe(
      "PAYPAL_CLIENT_ID=paypal-emulator-mock PAYPAL_CLIENT_SECRET=paypal-emulator-mock",
    );
    expect(row(block, "Emulator base")).toBe(
      "http://localhost:2999/api/mock (calls here are not recorded)",
    );
    expect(row(block, "API target")).toBe("Local emulator");
    expect(row(block, "Forward target")).toBe(
      "none: set the forward target in Settings, under Webhooks & sync",
    );
    expect(row(block, "MCP")).toBe(
      "http://localhost:2999/api/mcp (off: turn it on with MCP in the toolbar)",
    );
  });

  it.each([
    ["PAYPAL_EMULATOR_E2E=1", "PAYPAL_EMULATOR_E2E", "1"],
    ["CI=1", "CI", "1"],
    ["CI=true, as GitHub Actions sets it", "CI", "true"],
  ])("prints nothing under %s", async (_name, variable, value) => {
    vi.stubEnv(variable, value);
    await runRegister();

    expect(boot).toEqual(["seed"]);
    expect(info).not.toHaveBeenCalled();
  });

  // What this proves is the runtime check: vitest has no Edge bundle, so it
  // cannot show that nothing was hoisted into one. The dynamic import in
  // register() is what keeps lib/startup-wiring out of that compile.
  it("does nothing outside the nodejs runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await runRegister();

    expect(boot).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["live intent", "PAYPAL_ENVIRONMENT", "live", "live"],
    [
      "a blank PAYPAL_EMULATOR_DATA_DIR",
      "PAYPAL_EMULATOR_DATA_DIR",
      "   ",
      "PAYPAL_EMULATOR_DATA_DIR",
    ],
  ])(
    "leaves the refusal as the last word on %s",
    async (_name, variable, value, refusalNames) => {
      vi.stubEnv(variable, value);
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
        errors.push(String(msg));
      });
      // The real exit ends the process; throwing ends register() at the same
      // point, so anything printed after it would be a line the real boot
      // never reaches either.
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });

      await expect(runRegister()).rejects.toThrow("process.exit");

      expect(exit).toHaveBeenCalledWith(1);
      expect(errors.join("\n")).toContain(refusalNames);
      expect(info).not.toHaveBeenCalled();
      expect(boot).toEqual([]);
    },
  );
});

describe("the values", () => {
  it("uses PAYPAL_EMULATOR_MOCK_URL's port for every URL in the block", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", "http://127.0.0.1:3999/api/mock");
    const block = await currentBlock();

    const urls = block.match(/https?:\/\/[^\s)]+/g) ?? [];
    // Dashboard, proxy, emulator and MCP.
    expect(urls).toHaveLength(4);
    for (const url of urls) expect(new URL(url).port).toBe("3999");
  });

  it("says the target is locked under PAYPAL_EMULATOR_OFFLINE=1", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
    const block = await currentBlock();

    expect(row(block, "API target")).toBe(
      "Local emulator (locked by PAYPAL_EMULATOR_OFFLINE=1)",
    );
    expect(row(block, "Credentials")).toContain("paypal-emulator-mock");
  });

  describe("with a sandbox profile active", () => {
    beforeEach(async () => {
      const { ACTIVE_PROFILE_KEY, setConfig, setDataSource } =
        await import("@/lib/state-store");
      await restoreStoredProfile();
      await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
      await setDataSource("real");
    });

    afterEach(async () => {
      const { setDataSource } = await import("@/lib/state-store");
      await setDataSource("mock");
      await clearStoredProfiles();
    });

    it("names the sandbox target and prints no stored credential", async () => {
      const block = await currentBlock();

      expect(row(block, "API target")).toBe("PayPal sandbox");
      expect(row(block, "Credentials")).toBe(
        "your sandbox app's client id and secret, from developer.paypal.com under Apps & Credentials",
      );
      expect(row(block, "Emulator base")).toBe(
        "http://localhost:2999/api/mock (off while the API target is PayPal sandbox)",
      );
      expect(block).not.toContain(TEST_CLIENT_ID);
      expect(block).not.toContain(TEST_CLIENT_SECRET);
      expect(block).not.toContain("paypal-emulator-mock");
    });

    it("says the proxy makes no calls in the sandbox snapshot", async () => {
      const { setDataSource } = await import("@/lib/state-store");
      await setDataSource("snapshot");
      const block = await currentBlock();

      expect(row(block, "API target")).toBe(
        "PayPal sandbox, showing the sandbox snapshot: no PayPal calls until you click Go back online",
      );
    });

    it("still says locked when PAYPAL_EMULATOR_OFFLINE=1 outranks the profile", async () => {
      vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
      const block = await currentBlock();

      expect(row(block, "API target")).toBe(
        "Local emulator (locked by PAYPAL_EMULATOR_OFFLINE=1)",
      );
    });
  });

  describe("forward target and MCP", () => {
    afterEach(async () => {
      const { FORWARD_URL_KEY, setConfig } = await import("@/lib/state-store");
      const { setMcpEnabled } = await import("@/lib/mcp/enabled");
      await setConfig(FORWARD_URL_KEY, "");
      await setMcpEnabled(false);
    });

    it("names where the forward target came from", async () => {
      const { FORWARD_URL_KEY, setConfig } = await import("@/lib/state-store");
      await setConfig(FORWARD_URL_KEY, "http://127.0.0.1:4100/hooks");
      expect(row(await currentBlock(), "Forward target")).toBe(
        "http://127.0.0.1:4100/hooks (saved in Settings)",
      );

      vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "http://127.0.0.1:4200/hooks");
      expect(row(await currentBlock(), "Forward target")).toBe(
        "http://127.0.0.1:4200/hooks (from PAYPAL_EMULATOR_FORWARD_URL)",
      );
    });

    it("says when the MCP endpoint is on", async () => {
      const { setMcpEnabled } = await import("@/lib/mcp/enabled");
      await setMcpEnabled(true);
      expect(row(await currentBlock(), "MCP")).toBe(
        "http://localhost:2999/api/mcp (on)",
      );
    });
  });
});
