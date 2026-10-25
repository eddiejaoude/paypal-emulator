/**
 * The catalog control surface refuses an environment PayPal Emulator does not have
 * (app/api/catalog/[action]/route.ts and its CLI, scripts/catalog.mjs).
 *
 * `catalog:apply -- live` was a real command before #274. Afterwards the
 * route still measured `live` against the running mode and answered 409
 * "Restart PayPal Emulator in live mode, or target sandbox" — advice to do something
 * that now refuses to boot, and the CLI passed the env through unvalidated to
 * get it. So an unknown env is answered as unknown, at 400, by both halves,
 * and the sentence says what PayPal Emulator actually offers.
 *
 * The route is exercised through its exported handlers rather than over HTTP:
 * the refusal happens before any catalog work, so no emulator, no PayPal and
 * no lockfile are needed to reach it.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";

// No credentials, so the running mode is offline — which makes `sandbox` the
// mismatch case below, and keeps every valid target away from real PayPal.
tempDataDir("catalog-env", { environment: "offline", credentials: false });

const ROOT = resolve(__dirname, "../..");

/** The sentence both halves answer with, byte for byte. */
const UNKNOWN_ENV_MESSAGE =
  'Unknown environment "live". PayPal Emulator has no live mode: ' +
  "target offline or sandbox.";

/**
 * Loopback Host, no Origin — the CLI's own shape, which passes the
 * local-control gate the route runs before it looks at the env.
 */
function controlRequest(path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1:2999/api/catalog/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: "127.0.0.1:2999", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * The route module, imported per call, so `tempDataDir` above has redirected
 * `.paypal-emulator` before lib/state-store first reads it. Belt and braces since
 * #285: that path is resolved per use, not captured at module load.
 */
async function catalogRoute() {
  return import("@/app/api/catalog/[action]/route");
}

async function refusal(res: Response): Promise<{
  status: number;
  name: string;
  message: string;
}> {
  const body = (await res.json()) as { name: string; message: string };
  return { status: res.status, ...body };
}

describe("an environment PayPal Emulator does not have", () => {
  it("is refused by POST /api/catalog/apply with a 400 and no mention of live mode", async () => {
    const { POST } = await catalogRoute();

    const answer = await refusal(
      await POST(controlRequest("apply", { env: "live" }), {
        params: Promise.resolve({ action: "apply" }),
      }),
    );

    expect(answer).toEqual({
      status: 400,
      name: "CATALOG_ENV_UNKNOWN",
      message: UNKNOWN_ENV_MESSAGE,
    });
    // The old answer told the developer to restart in a mode that refuses to
    // start. Nothing in the new one can be read as "live is available".
    expect(answer.message).not.toContain("Restart PayPal Emulator");
    expect(answer.message).not.toContain("live mode,");
  });

  it("is refused by GET /api/catalog/status too", async () => {
    const { GET } = await catalogRoute();

    // Both verbs share one gate; a refusal on only the mutating one would
    // still let `catalog:status -- live` report on the wrong environment.
    expect(
      await refusal(
        await GET(controlRequest("status?env=live"), {
          params: Promise.resolve({ action: "status" }),
        }),
      ),
    ).toEqual({
      status: 400,
      name: "CATALOG_ENV_UNKNOWN",
      message: UNKNOWN_ENV_MESSAGE,
    });
  });

  it("is refused for any other unrecognised value, casing included", async () => {
    const { POST } = await catalogRoute();

    for (const env of ["LIVE", "production", "Sandbox"]) {
      const answer = await refusal(
        await POST(controlRequest("plan", { env }), {
          params: Promise.resolve({ action: "plan" }),
        }),
      );
      expect(answer.status).toBe(400);
      expect(answer.name).toBe("CATALOG_ENV_UNKNOWN");
      expect(answer.message).toContain(`Unknown environment "${env}"`);
    }
  });

  it("still measures a REAL environment against the running mode", async () => {
    const { POST } = await catalogRoute();

    // The 400 gate must not swallow the mismatch: `sandbox` is a target
    // PayPal Emulator has, this process is offline, and that answer stays a 409 whose
    // advice is now actionable again.
    const answer = await refusal(
      await POST(controlRequest("plan", { env: "sandbox" }), {
        params: Promise.resolve({ action: "plan" }),
      }),
    );

    expect(answer.status).toBe(409);
    expect(answer.name).toBe("CATALOG_ENV_MISMATCH");
    expect(answer.message).toContain("Restart PayPal Emulator in sandbox mode");
  });
});

describe("the CLI", () => {
  it("refuses live locally, before it opens a connection to PayPal Emulator", () => {
    let status: number | undefined;
    let stderr = "";
    let stdout = "";
    try {
      execFileSync("node", ["scripts/catalog.mjs", "apply", "live"], {
        cwd: ROOT,
        encoding: "utf8",
        // Captured, not inherited: execFileSync echoes a child's stderr to
        // the parent by default, and the refusal is the expected outcome
        // here — printing it would read as a failure in the suite's output.
        stdio: ["ignore", "pipe", "pipe"],
        // A port nothing listens on: if the CLI had round-tripped this to
        // the route, the failure would be a connection error instead of the
        // refusal, which is what makes "before it opens a connection"
        // observable rather than inferred.
        env: {
          ...process.env,
          PAYPAL_EMULATOR_URL: "http://127.0.0.1:1",
          NO_COLOR: "1",
        },
      });
    } catch (error) {
      const failure = error as {
        status?: number;
        stderr?: string;
        stdout?: string;
      };
      status = failure.status;
      stderr = failure.stderr ?? "";
      stdout = failure.stdout ?? "";
    }

    expect(status).toBe(1);
    expect(stderr).toContain(UNKNOWN_ENV_MESSAGE);
    expect(stderr).not.toContain("fetch");
    expect(stderr).not.toContain("ECONNREFUSED");
    // Everything the refusal prints, held to the Voice rule the coverage
    // gate's output is (#460): the sentence on stderr and the usage text the
    // CLI follows it with on stdout, which carried two em dashes before.
    expect(stdout).toContain("Usage: npm run catalog:");
    expect(`${stdout}${stderr}`).not.toMatch(/[\u2014\u2013]/);
  });
});
