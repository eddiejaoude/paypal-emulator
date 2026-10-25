/**
 * The contract suite's configuration gate — the rules that decide whether a
 * sandbox run happens at all.
 *
 * Four of these are safety properties, so they are tested from BOTH sides
 * (CONTRIBUTING.md → "Negative tests for every gate"):
 *
 *   • credentials absent OR empty → skip, never a failure, never a request;
 *   • a non-sandbox API base → a thrown refusal, BEFORE any network call. The
 *     "before" is not taken on trust: `fetch` is stubbed with a spy that fails
 *     the test if it is ever called;
 *   • a live-declaring environment → the same refusal;
 *   • PAYPAL_CONTRACT_REQUIRED → the skip becomes a refusal naming the
 *     missing prerequisite, and every spelling short of exactly "1" leaves
 *     the skip alone, because an accidental empty value that armed a gate
 *     would be a worse bug than the one the gate exists for (#283).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_BASE_VAR,
  CLIENT_ID_VAR,
  CLIENT_SECRET_VAR,
  ContractConfigError,
  CONTRACT_ENV_FILE,
  loadContractConfig,
  mergeContractEnv,
  parseEnvFile,
  REQUIRED_OFF,
  REQUIRED_ON,
  REQUIRED_VAR,
  resolveContractConfig,
  SANDBOX_API_BASE,
  SETUP_INSTRUCTIONS,
} from "../contract/support/config";
import { assertSandboxReachable } from "../contract/global-setup";
import type {
  ContractClient,
  ContractExchange,
  ContractRequest,
} from "../contract/support/exchange";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CREDENTIALS = {
  [CLIENT_ID_VAR]: "AeA1QIZXiflr1_-r0U2UbWTa7dK5N1Nv0000000000000000",
  [CLIENT_SECRET_VAR]: "ELtVxAjhT7cJimnz5-Nsx9k2reTKSVfErNQF-000000000000",
};

/**
 * PayPal's live REST base, assembled from its labels rather than written out.
 *
 * The refusal has to be exercised against the host a mistake would actually
 * reach, so this case cannot be softened to some other remote host — but the
 * literal appears nowhere in the tree, and tests/unit/no-live-host.test.ts
 * keeps it that way (#274).
 */
const LIVE_BASE = `https://${["api-m", "paypal", "com"].join(".")}`;

/**
 * The same live API under PayPal's bare `api` label — a base a developer
 * copying from an older integration guide would arrive with. Assembled for
 * the reason above; tests/unit/no-live-host.test.ts scans for this spelling
 * too since the #274 review.
 */
const LIVE_BASE_ALIAS = `https://${["api", "paypal", "com"].join(".")}`;

describe("parseEnvFile", () => {
  it("reads the shapes a hand-written credentials file has", () => {
    expect(
      parseEnvFile(
        [
          "# a comment",
          "",
          `${CLIENT_ID_VAR}=plain-value`,
          `export ${CLIENT_SECRET_VAR}="quoted value"`,
          "  SPACED = spaced  ",
          "NOT_A_PAIR",
          "=novalue",
        ].join("\n"),
      ),
    ).toEqual({
      [CLIENT_ID_VAR]: "plain-value",
      [CLIENT_SECRET_VAR]: "quoted value",
      SPACED: "spaced",
    });
  });

  it("keeps a secret's own punctuation intact", () => {
    // No variable expansion, deliberately: a PayPal secret containing $ or #
    // must survive byte for byte.
    const secret = "A$b#c-d_e/f+g=";
    expect(parseEnvFile(`${CLIENT_SECRET_VAR}=${secret}`)).toEqual({
      [CLIENT_SECRET_VAR]: secret,
    });
  });
});

describe("environment precedence", () => {
  it("lets a value already in the process beat the file", () => {
    const merged = mergeContractEnv(
      { [CLIENT_ID_VAR]: "from-the-process" },
      { [CLIENT_ID_VAR]: "from-the-file", [CLIENT_SECRET_VAR]: "file-secret" },
    );
    // This is what lets the GitHub Action inject repository secrets with no
    // file at all, and a developer override one inline for a single run.
    expect(merged[CLIENT_ID_VAR]).toBe("from-the-process");
    expect(merged[CLIENT_SECRET_VAR]).toBe("file-secret");
  });

  it("treats an exported-but-empty variable as absent", () => {
    const merged = mergeContractEnv(
      { [CLIENT_ID_VAR]: "   " },
      { [CLIENT_ID_VAR]: "from-the-file" },
    );
    expect(merged[CLIENT_ID_VAR]).toBe("from-the-file");
  });
});

describe("missing credentials", () => {
  it("skips, naming both variables, when neither is set", () => {
    const config = resolveContractConfig({});
    expect(config.ready).toBe(false);
    if (config.ready) return;
    expect(config.reason).toContain(CLIENT_ID_VAR);
    expect(config.reason).toContain(CLIENT_SECRET_VAR);
  });

  it("skips when a variable is present but empty", () => {
    const config = resolveContractConfig({
      ...CREDENTIALS,
      [CLIENT_SECRET_VAR]: "",
    });
    expect(config.ready).toBe(false);
    if (config.ready) return;
    expect(config.reason).toContain(CLIENT_SECRET_VAR);
    expect(config.reason).not.toContain(CLIENT_ID_VAR);
  });

  it("is ready, on the sandbox base, when both are set", () => {
    const config = resolveContractConfig(CREDENTIALS);
    expect(config).toEqual({
      ready: true,
      apiBase: SANDBOX_API_BASE,
      clientId: CREDENTIALS[CLIENT_ID_VAR],
      clientSecret: CREDENTIALS[CLIENT_SECRET_VAR],
      // Nothing declared the sandbox necessary, so the run may still skip
      // and the preflight below is not owed.
      required: false,
    });
  });

  it("prints instructions naming the file, the variables and the host", () => {
    expect(SETUP_INSTRUCTIONS).toContain(CONTRACT_ENV_FILE);
    expect(SETUP_INSTRUCTIONS).toContain(CLIENT_ID_VAR);
    expect(SETUP_INSTRUCTIONS).toContain(CLIENT_SECRET_VAR);
    expect(SETUP_INSTRUCTIONS).toContain("npm run test:contract");
    expect(SETUP_INSTRUCTIONS).toContain("developer.paypal.com/dashboard");
    expect(SETUP_INSTRUCTIONS).toContain(SANDBOX_API_BASE);
  });
});

describe("live endpoints", () => {
  /** Fails the test if the gate reaches the network before refusing. */
  function forbidFetch(): void {
    vi.stubGlobal("fetch", () => {
      throw new Error("the configuration gate made a network request");
    });
  }

  it.each([
    LIVE_BASE,
    LIVE_BASE_ALIAS,
    `${LIVE_BASE}/v2/checkout`,
    "https://evil.example",
    "https://api-m.sandbox.paypal.com.evil.example",
  ])("refuses %s before making a request", (base) => {
    forbidFetch();
    let thrown: unknown;
    try {
      resolveContractConfig({ ...CREDENTIALS, [API_BASE_VAR]: base });
    } catch (error) {
      thrown = error;
    }
    vi.unstubAllGlobals();

    expect(thrown).toBeInstanceOf(ContractConfigError);
    const message = thrown instanceof Error ? thrown.message : "";
    expect(message).toContain(new URL(base).host);
    expect(message).toContain("No request was made");
    // The message has to say what to do, not only that it refused.
    expect(message).toContain(API_BASE_VAR);
  });

  it("refuses a live base even with no credentials", () => {
    // Otherwise the run would skip quietly and the developer would add
    // credentials to a suite already pointed at production.
    expect(() => resolveContractConfig({ [API_BASE_VAR]: LIVE_BASE })).toThrow(
      ContractConfigError,
    );
  });

  it("refuses a plain-http sandbox base", () => {
    expect(() =>
      resolveContractConfig({
        ...CREDENTIALS,
        [API_BASE_VAR]: "http://api-m.sandbox.paypal.com",
      }),
    ).toThrow(/https/);
  });

  it("refuses a base that is not a URL at all", () => {
    expect(() =>
      resolveContractConfig({ ...CREDENTIALS, [API_BASE_VAR]: "sandbox" }),
    ).toThrow(ContractConfigError);
  });

  it.each(["api-m.sandbox.paypal.com", "api.sandbox.paypal.com"])(
    "accepts the sandbox host %s",
    (host) => {
      const config = resolveContractConfig({
        ...CREDENTIALS,
        [API_BASE_VAR]: `https://${host}/`,
      });
      expect(config.ready).toBe(true);
      if (!config.ready) return;
      expect(config.apiBase).toBe(`https://${host}`);
    },
  );

  it("refuses to run in an environment that has declared live intent", () => {
    forbidFetch();
    let thrown: unknown;
    try {
      resolveContractConfig({ ...CREDENTIALS, PAYPAL_ENVIRONMENT: "live" });
    } catch (error) {
      thrown = error;
    }
    vi.unstubAllGlobals();
    expect(thrown).toBeInstanceOf(ContractConfigError);
    expect(thrown instanceof Error ? thrown.message : "").toContain(
      "PAYPAL_ENVIRONMENT=live",
    );
  });

  it("still runs when PayPal Emulator itself is pointed at sandbox", () => {
    const config = resolveContractConfig({
      ...CREDENTIALS,
      PAYPAL_ENVIRONMENT: "sandbox",
    });
    expect(config.ready).toBe(true);
  });
});

describe("loadContractConfig", () => {
  it("reads the credentials file from the repo root", () => {
    const root = mkdtempSync(join(tmpdir(), "emulator-contract-config-"));
    try {
      writeFileSync(
        join(root, CONTRACT_ENV_FILE),
        `${CLIENT_ID_VAR}=file-id\n${CLIENT_SECRET_VAR}=file-secret\n`,
      );
      const config = loadContractConfig(root, {});
      expect(config.ready).toBe(true);
      if (!config.ready) return;
      expect(config.clientId).toBe("file-id");
      expect(config.clientSecret).toBe("file-secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips when the file does not exist", () => {
    const root = mkdtempSync(join(tmpdir(), "emulator-contract-config-"));
    try {
      expect(loadContractConfig(root, {}).ready).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * The message of the `ContractConfigError` `provoke` threw, or "" when it
 * threw nothing. An assertion on "" is what reports a gate that has stopped
 * refusing, rather than a test that passes because `toThrow` was never
 * reached.
 */
function refusalFrom(provoke: () => unknown): string {
  try {
    provoke();
  } catch (error) {
    if (error instanceof ContractConfigError) return error.message;
    throw error;
  }
  return "";
}

describe("the required gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves the skip alone when nothing declared the sandbox necessary", () => {
    const config = resolveContractConfig({});
    expect(config.ready).toBe(false);
    if (config.ready) return;
    expect(config.reason).toContain(CLIENT_ID_VAR);
  });

  // The boundary that matters most: a half-written .env.contract.local, a
  // workflow `env:` block whose secret was never set, or `export
  // PAYPAL_CONTRACT_REQUIRED=` in a shell profile all arrive here. An empty
  // value that armed the gate would fail every contributor's run for a
  // variable they never set.
  it.each([undefined, "", "   ", REQUIRED_OFF, ` ${REQUIRED_OFF} `])(
    "treats %o as unset, so an empty or 0 value cannot arm the gate",
    (value) => {
      const config = resolveContractConfig({ [REQUIRED_VAR]: value });
      expect(config.ready).toBe(false);
    },
  );

  it("fails instead of skipping, naming both variables and the file", () => {
    const message = refusalFrom(() =>
      resolveContractConfig({ [REQUIRED_VAR]: REQUIRED_ON }),
    );
    expect(message).toContain(CLIENT_ID_VAR);
    expect(message).toContain(CLIENT_SECRET_VAR);
    // What to do about it, not only that it refused.
    expect(message).toContain(CONTRACT_ENV_FILE);
    expect(message).toContain(`${REQUIRED_VAR}=${REQUIRED_OFF}`);
    expect(message).toContain("No request was made");
  });

  it("names only the prerequisite that is missing, not both", () => {
    const message = refusalFrom(() =>
      resolveContractConfig({
        ...CREDENTIALS,
        [CLIENT_SECRET_VAR]: "",
        [REQUIRED_VAR]: REQUIRED_ON,
      }),
    );
    expect(message).toContain(CLIENT_SECRET_VAR);
    expect(message).not.toContain(CLIENT_ID_VAR);
  });

  it.each([REQUIRED_ON, ` ${REQUIRED_ON} `])(
    "marks a ready run required when the flag is %o",
    (value) => {
      const config = resolveContractConfig({
        ...CREDENTIALS,
        [REQUIRED_VAR]: value,
      });
      expect(config.ready).toBe(true);
      if (!config.ready) return;
      expect(config.required).toBe(true);
    },
  );

  // Refused rather than ignored: on a flag whose unrecognised value would
  // mean "may skip", ignoring it is the silent green run #283 is about.
  it.each(["true", "yes", "on", "2", "1 1"])(
    "refuses %o rather than reading it as either answer",
    (value) => {
      const message = refusalFrom(() =>
        resolveContractConfig({ ...CREDENTIALS, [REQUIRED_VAR]: value }),
      );
      expect(message).toContain(REQUIRED_VAR);
      expect(message).toContain(REQUIRED_ON);
      expect(message).toContain(REQUIRED_OFF);
    },
  );

  it("arms the gate from the process, over a file that says it may skip", () => {
    // `process.env` itself, not a narrowed copy: what this case defends is
    // the merge inside loadContractConfig, where a stale .env.contract.local
    // sits UNDER the exported variable. The Action's shape is the same one,
    // with a repository secret in place of the shell export. Everything else
    // the gate reads is stubbed empty so a maintainer who really has sandbox
    // credentials, an API base override or PAYPAL_ENVIRONMENT in their shell
    // sees the same refusal CI would.
    vi.stubEnv(REQUIRED_VAR, REQUIRED_ON);
    vi.stubEnv(CLIENT_ID_VAR, "");
    vi.stubEnv(CLIENT_SECRET_VAR, "");
    vi.stubEnv(API_BASE_VAR, "");
    vi.stubEnv("PAYPAL_ENVIRONMENT", "");
    const root = mkdtempSync(join(tmpdir(), "emulator-contract-config-"));
    try {
      writeFileSync(
        join(root, CONTRACT_ENV_FILE),
        `${REQUIRED_VAR}=${REQUIRED_OFF}\n`,
      );
      const message = refusalFrom(() => loadContractConfig(root, process.env));
      expect(message).toContain(CLIENT_ID_VAR);
      expect(message).toContain(CLIENT_SECRET_VAR);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the required gate's sandbox preflight", () => {
  /** A client that answers one canned exchange, or throws like a transport. */
  function clientAnswering(
    answer: Partial<ContractExchange> | Error,
  ): ContractClient {
    return {
      surface: "sandbox",
      send: (request: ContractRequest): Promise<ContractExchange> => {
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve({
          surface: "sandbox",
          method: request.method,
          path: request.path,
          status: 200,
          body: { access_token: "not-a-real-token" },
          debugId: null,
          requestId: null,
          requestHeaders: {},
          ...answer,
        });
      },
    };
  }

  it("passes when the sandbox answers the token exchange", async () => {
    await expect(
      assertSandboxReachable(clientAnswering({}), SANDBOX_API_BASE),
    ).resolves.toBeUndefined();
  });

  it("refuses a 401, naming the app the credentials must belong to", async () => {
    const error = await assertSandboxReachable(
      clientAnswering({ status: 401, debugId: "abc123" }),
      SANDBOX_API_BASE,
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ContractConfigError);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("401");
    expect(message).toContain(SANDBOX_API_BASE);
    expect(message).toContain("SANDBOX app");
    expect(message).toContain("abc123");
  });

  it("refuses an unreachable host, keeping the transport error as the cause", async () => {
    const transport = new Error("getaddrinfo ENOTFOUND api-m.sandbox.test");
    const error = await assertSandboxReachable(
      clientAnswering(transport),
      SANDBOX_API_BASE,
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ContractConfigError);
    expect(error instanceof Error ? error.message : "").toContain("ENOTFOUND");
    // The cause is the half that says why, and a bare rethrow would have lost
    // it behind a message about prerequisites.
    expect(error instanceof Error ? error.cause : null).toBe(transport);
  });

  it("never prints the request, which is the credential", async () => {
    const message = await assertSandboxReachable(
      clientAnswering({ status: 401, body: { error: "invalid_client" } }),
      SANDBOX_API_BASE,
    ).catch((error: unknown) => (error instanceof Error ? error.message : ""));

    expect(message).not.toContain("invalid_client");
    expect(message).not.toContain("grant_type");
  });
});
