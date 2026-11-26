/**
 * The wiring block PayPal Emulator prints once at startup (#1025).
 *
 * Asserted through the REAL boot hook where the issue's criteria are about
 * the boot (once, after the seed, never past a refusal, only in the nodejs
 * runtime, silent under PAYPAL_EMULATOR_E2E=1 and CI), and through the reader plus
 * formatter where they are about a value (the target, the port, what the
 * credentials line may contain).
 *
 * The same values as JSON, `GET /api/paypal-emulator/wiring` (#1258), are
 * held here too, because they are the same reader and the same URL helper.
 *
 * @route /api/paypal-emulator/wiring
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
  vi.stubEnv("PAYPAL_EMULATOR_MCP", undefined);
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

/** `GET /api/paypal-emulator/wiring`, as a script on this machine calls it. */
async function wiringRoute(host = "localhost:2999"): Promise<Response> {
  const { GET } = await import("@/app/api/paypal-emulator/wiring/route");
  return GET(
    new Request("http://localhost:2999/api/paypal-emulator/wiring", {
      headers: { host },
    }),
  );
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
    // What a handler configures to verify the deliveries PayPal Emulator
    // signs, and the certificate those deliveries name (#1244): the same
    // values Connect step 2 shows.
    expect(row(block, "Webhook id")).toBe(
      "PAYPAL_WEBHOOK_ID=WH-MOCK-EP-EMULATOR (for deliveries PayPal Emulator signs)",
    );
    const { certificateUrl } = await import("@/lib/emulator/cert");
    expect(row(block, "Cert URL")).toBe(
      `${certificateUrl()} (PAYPAL-CERT-URL on those deliveries)`,
    );
    expect(certificateUrl()).toMatch(
      /^http:\/\/localhost:2999\/api\/mock\/v1\/notifications\/certs\/CERT-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}$/,
    );
    expect(row(block, "MCP")).toBe(
      "http://localhost:2999/api/mcp (off: turn it on with MCP in the toolbar, or start with PAYPAL_EMULATOR_MCP=1)",
    );
    // No command to register an endpoint that answers 404.
    expect(block).not.toContain("Connect an agent");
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
    // Dashboard, proxy, emulator, the certificate (#1244) and MCP.
    expect(urls).toHaveLength(5);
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
      // The id to configure is the endpoint PayPal delivers to, never the
      // emulator's own (#1244), and the emulator's cert route is off with it.
      expect(row(block, "Webhook id")).toBe(
        "the id of the endpoint PayPal delivers to; with the tunnel on, Connect shows it",
      );
      expect(block).not.toContain("WH-MOCK-EP-EMULATOR");
      expect(row(block, "Cert URL")).toMatch(
        /^http:\/\/localhost:2999\/api\/mock\/v1\/notifications\/certs\/CERT-\S+ \(PAYPAL-CERT-URL on deliveries PayPal Emulator signs; off while the API target is PayPal sandbox\)$/,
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

    it("tells an agent to use its own sandbox app's pair and prints no stored credential", async () => {
      const { formatMcpInstructions, readStartupWiring } =
        await import("@/lib/startup-wiring");
      const text = formatMcpInstructions(await readStartupWiring());

      expect(text).toContain(
        "PAYPAL_API_BASE=http://localhost:2999/api/paypal with your sandbox app's client id and secret",
      );
      expect(text).toContain("in sandbox a real buyer approves");
      expect(text).not.toContain(TEST_CLIENT_ID);
      expect(text).not.toContain(TEST_CLIENT_SECRET);
      expect(text).not.toContain("paypal-emulator-mock");
    });
  });

  describe("the webhook id rule Connect shares (#1337 review)", () => {
    it.each([
      ["the emulator, no tunnel", "offline", null, "WH-MOCK-EP-EMULATOR"],
      ["the sandbox, no tunnel", "sandbox", null, null],
      ["the sandbox, a tunnel", "sandbox", "WH-TUNNEL-1", "WH-TUNNEL-1"],
      // A tunnel registration kept through a switch to the emulator signs
      // nothing the emulator sends (lib/emulator/events.ts, webhookIdFor).
      [
        "the emulator, a tunnel kept",
        "offline",
        "WH-TUNNEL-1",
        "WH-MOCK-EP-EMULATOR",
      ],
    ] as const)("on %s", async (_case, mode, tunnel, expected) => {
      const { handlerWebhookId } = await import("@/lib/emulator/cert");
      expect(handlerWebhookId(mode, tunnel)).toBe(expected);
    });

    it("prints the tunnel's id on the sandbox target, named as the endpoint PayPal delivers to", async () => {
      const { formatStartupWiring, readStartupWiring } =
        await import("@/lib/startup-wiring");
      const block = formatStartupWiring({
        ...(await readStartupWiring()),
        target: { kind: "sandbox", snapshot: false },
        webhookId: "WH-TUNNEL-1",
      });
      expect(row(block, "Webhook id")).toBe(
        "PAYPAL_WEBHOOK_ID=WH-TUNNEL-1 (the tunnel's endpoint, which PayPal delivers to)",
      );
    });

    it("prints the emulator's id on the emulator target while a tunnel registration is kept", async () => {
      const { getTunnelState, setTunnelWebhookId } =
        await import("@/lib/tunnel");
      setTunnelWebhookId("WH-TUNNEL-KEPT", null);
      try {
        expect(getTunnelState().webhookId).toBe("WH-TUNNEL-KEPT");
        const block = await currentBlock();
        expect(row(block, "API target")).toBe("Local emulator");
        expect(row(block, "Webhook id")).toBe(
          "PAYPAL_WEBHOOK_ID=WH-MOCK-EP-EMULATOR (for deliveries PayPal Emulator signs)",
        );
        expect(block).not.toContain("WH-TUNNEL-KEPT");
      } finally {
        // Back to no tunnel state at all, as the other cases expect, the way
        // webhook-route-edge-headers.test.ts resets it.
        delete globalThis.__paypalEmulatorTunnel;
      }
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

    it("says when the MCP endpoint is on from the toolbar, and how to connect", async () => {
      const { setMcpEnabled } = await import("@/lib/mcp/enabled");
      await setMcpEnabled(true);
      const block = await currentBlock();
      expect(row(block, "MCP")).toBe("http://localhost:2999/api/mcp (on)");
      expect(row(block, "Connect an agent")).toBe(
        "claude mcp add --transport http paypal-emulator http://localhost:2999/api/mcp",
      );
    });

    it("says the endpoint is locked on under PAYPAL_EMULATOR_MCP=1, with nothing stored", async () => {
      vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
      const block = await currentBlock();
      expect(row(block, "MCP")).toBe(
        "http://localhost:2999/api/mcp (on, locked by PAYPAL_EMULATOR_MCP=1)",
      );
      expect(row(block, "Connect an agent")).toBe(
        "claude mcp add --transport http paypal-emulator http://localhost:2999/api/mcp",
      );
      // The pin never writes the flag the toolbar owns.
      const { getConfig } = await import("@/lib/state-store");
      expect(await getConfig("mcp_enabled", "false")).toBe("false");
    });

    it.each(["true", "0", "yes", ""])(
      "boundary: PAYPAL_EMULATOR_MCP=%j is not a pin, so the stored flag decides",
      async (value) => {
        vi.stubEnv("PAYPAL_EMULATOR_MCP", value);
        expect(row(await currentBlock(), "MCP")).toBe(
          "http://localhost:2999/api/mcp (off: turn it on with MCP in the toolbar, or start with PAYPAL_EMULATOR_MCP=1)",
        );

        const { setMcpEnabled } = await import("@/lib/mcp/enabled");
        await setMcpEnabled(true);
        expect(row(await currentBlock(), "MCP")).toBe(
          "http://localhost:2999/api/mcp (on)",
        );
      },
    );
  });
});

describe("the MCP initialize instructions", () => {
  async function instructions(): Promise<string> {
    const { formatMcpInstructions, readStartupWiring } =
      await import("@/lib/startup-wiring");
    return formatMcpInstructions(await readStartupWiring());
  }

  it("names get_status first, the block's proxy base and pair, the approval tools and the guide", async () => {
    const text = await instructions();
    const block = await currentBlock();

    expect(text.split("\n")[1]).toMatch(/^1\. Call get_status first/);
    // The same values the terminal prints, not a second copy of them.
    expect(text).toContain(row(block, "Point your app at"));
    expect(text).toContain(row(block, "Credentials"));
    expect(text).toContain(
      "PAYPAL_CLIENT_ID=paypal-emulator-mock PAYPAL_CLIENT_SECRET=paypal-emulator-mock",
    );
    for (const tool of [
      "create_order",
      "approve_order",
      "capture_order",
      "authorize_order",
      "create_subscription",
      "approve_subscription",
      "cancel_approval",
      "fire_mock_webhook",
    ]) {
      expect(text).toContain(tool);
    }
    // No forward target: a sentence, not the block's "none: set …" value.
    expect(text).toContain(
      "4. fire_mock_webhook sends a signed webhook event to the forward target. None is set: set the forward target in Settings, under Webhooks & sync.",
    );
    expect(text).toContain("http://localhost:2999/docs/failure-simulation");
    expect(text).toContain("http://localhost:2999/docs/mcp");
  });

  it("boundary: names the forward target's URL when one is set", async () => {
    const { formatMcpInstructions, readStartupWiring } =
      await import("@/lib/startup-wiring");
    const text = formatMcpInstructions({
      ...(await readStartupWiring()),
      forward: { url: "http://127.0.0.1:4100/hooks", source: "settings" },
    });
    expect(text).toContain(
      "4. fire_mock_webhook sends a signed webhook event to the forward target, http://127.0.0.1:4100/hooks.",
    );
    expect(text).not.toContain("None is set");
  });

  it("boundary: stays under 1,500 characters with the longest values, with no em or en dash", async () => {
    const { formatMcpInstructions, readStartupWiring } =
      await import("@/lib/startup-wiring");
    const text = formatMcpInstructions({
      ...(await readStartupWiring()),
      target: { kind: "sandbox", snapshot: false },
      forward: {
        url: `http://127.0.0.1:4100/${"hooks/".repeat(20)}`,
        source: "env",
      },
    });

    expect(text.length).toBeLessThan(1500);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});

describe("GET /api/paypal-emulator/wiring", () => {
  const OFFLINE_ANSWER = {
    origin: "http://localhost:2999",
    proxyBaseUrl: "http://localhost:2999/api/paypal",
    emulatorBaseUrl: "http://localhost:2999/api/mock",
    target: { kind: "emulator", pinned: false },
    forward: null,
    mcpEnabled: false,
    mcpPinned: false,
    webhookId: "WH-MOCK-EP-EMULATOR",
    // The certificate's id is its fingerprint, minted per data dir.
    certUrl: expect.stringMatching(
      /^http:\/\/localhost:2999\/api\/mock\/v1\/notifications\/certs\/CERT-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}$/,
    ),
    dashboardUrl: "http://localhost:2999/dashboard",
    mcpUrl: "http://localhost:2999/api/mcp",
    emulatorCredentials: {
      clientId: "paypal-emulator-mock",
      clientSecret: "paypal-emulator-mock",
    },
  };

  it("answers the block's values as JSON, with the emulator's pair", async () => {
    const res = await wiringRoute();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(OFFLINE_ANSWER);
  });

  it.each([
    ["CI=1", "CI", "1"],
    ["PAYPAL_EMULATOR_E2E=1", "PAYPAL_EMULATOR_E2E", "1"],
  ])(
    "answers the same under %s, where the block is not printed",
    async (_name, variable, value) => {
      vi.stubEnv(variable, value);
      expect(await (await wiringRoute()).json()).toEqual(OFFLINE_ANSWER);
    },
  );

  it("says MCP is on and pinned under PAYPAL_EMULATOR_MCP=1", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    expect(await (await wiringRoute()).json()).toEqual({
      ...OFFLINE_ANSWER,
      mcpEnabled: true,
      mcpPinned: true,
    });
  });

  it("follows the bound port, as the printed block does", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", "http://127.0.0.1:3999/api/mock");
    const body = (await (await wiringRoute()).json()) as Record<
      string,
      unknown
    >;

    for (const key of [
      "origin",
      "proxyBaseUrl",
      "emulatorBaseUrl",
      "dashboardUrl",
      "mcpUrl",
      "certUrl",
    ]) {
      expect(new URL(String(body[key])).port, key).toBe("3999");
    }
  });

  it("composes the dashboard and MCP URLs with the block's own helper", async () => {
    const { readStartupWiring, wiringJson, wiringUrls } =
      await import("@/lib/startup-wiring");
    const wiring = await readStartupWiring();
    const { dashboardUrl, mcpUrl } = wiringUrls(wiring.origin);

    const block = await currentBlock();
    expect(row(block, "Dashboard")).toBe(dashboardUrl);
    expect(row(block, "MCP").startsWith(`${mcpUrl} (`)).toBe(true);
    expect(wiringJson(wiring)).toMatchObject({ dashboardUrl, mcpUrl });
  });

  it("refuses a tunneled Host", async () => {
    const res = await wiringRoute("friendly-turtle-runs.trycloudflare.com");

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
    });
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

    it("names the sandbox target and returns no credential at all", async () => {
      const text = await (await wiringRoute()).text();
      const body = JSON.parse(text) as Record<string, unknown>;

      expect(body.target).toEqual({ kind: "sandbox", snapshot: false });
      expect(body).not.toHaveProperty("emulatorCredentials");
      expect(text).not.toContain(TEST_CLIENT_ID);
      expect(text).not.toContain(TEST_CLIENT_SECRET);
      expect(text).not.toContain("paypal-emulator-mock");
    });
  });
});
