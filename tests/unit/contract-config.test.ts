/**
 * The contract suite's configuration gate — the rules that decide whether a
 * sandbox run happens at all.
 *
 * Three of these are safety properties, so they are tested from BOTH sides
 * (CONTRIBUTING.md → "Negative tests for every gate"):
 *
 *   • credentials absent OR empty → skip, never a failure, never a request;
 *   • a non-sandbox API base → a thrown refusal, BEFORE any network call. The
 *     "before" is not taken on trust: `fetch` is stubbed with a spy that fails
 *     the test if it is ever called;
 *   • a live-declaring environment → the same refusal.
 */
import { describe, expect, it, vi } from "vitest";
import {
  API_BASE_VAR,
  CLIENT_ID_VAR,
  CLIENT_SECRET_VAR,
  ContractConfigError,
  CONTRACT_ENV_FILE,
  loadContractConfig,
  mergeContractEnv,
  parseEnvFile,
  resolveContractConfig,
  SANDBOX_API_BASE,
  SETUP_INSTRUCTIONS,
} from "../contract/support/config";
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

  it("still runs when Studio itself is pointed at sandbox", () => {
    const config = resolveContractConfig({
      ...CREDENTIALS,
      PAYPAL_ENVIRONMENT: "sandbox",
    });
    expect(config.ready).toBe(true);
  });
});

describe("loadContractConfig", () => {
  it("reads the credentials file from the repo root", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-contract-config-"));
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
    const root = mkdtempSync(join(tmpdir(), "studio-contract-config-"));
    try {
      expect(loadContractConfig(root, {}).ready).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
