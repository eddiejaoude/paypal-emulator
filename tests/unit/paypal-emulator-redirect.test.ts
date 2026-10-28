import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { paypalEmulatorRedirect } from "@/components/dashboard/connect-snippets";

/**
 * `paypal-emulator-redirect.mjs` is the file the Connect page and the v6 sample docs
 * page tell a developer to load into their own Node process (#308). It is
 * the only thing between PayPal's official SDK, which has no base URL
 * setting, and PayPal Emulator: if it rewrites a call wrongly, the developer's first
 * request goes to PayPal with `paypal-emulator-mock` credentials and fails with a 401
 * that reads as PayPal Emulator's fault.
 *
 * So the snippet's own text is written to disk and loaded with
 * `node --import`, exactly as the docs say, and a stand-in server records
 * what arrives. The real SDK was checked by hand against PayPal's v6 sample
 * (commit `a318bcf`) and a Next.js route handler, as #308 records; what this
 * pins is every call shape Node offers, since the SDK's axios reaches
 * `https.request` and the sample's own calls use `fetch`.
 */

const run = promisify(execFile);

let server: Server;
let origin = "";
let received: string[] = [];
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "paypal-emulator-redirect-"));
  writeFileSync(
    join(dir, "paypal-emulator-redirect.mjs"),
    paypalEmulatorRedirect,
  );
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      received.push(`${req.method} ${req.url} ${body}`.trim());
      res.end("{}");
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("stand-in server has no TCP address");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs an ES module script with the preload loaded first, as the docs do. */
async function withPreload(script: string, apiBase: string) {
  received = [];
  return run(
    process.execPath,
    [
      "--import",
      "./paypal-emulator-redirect.mjs",
      "--input-type=module",
      "-e",
      script,
    ],
    { cwd: dir, env: { ...process.env, PAYPAL_API_BASE: apiBase } },
  );
}

/** Waits for one `https`/`http` ClientRequest to finish. */
const DONE = `const done = (req) => new Promise((ok, fail) => {
  req.on("response", (res) => { res.resume(); res.on("end", ok); });
  req.on("error", fail);
});`;

describe("paypal-emulator-redirect.mjs", () => {
  it("sends every Node call shape for both PayPal sandbox hosts to PAYPAL_API_BASE, path, query, method and body intact", async () => {
    const { stderr } = await withPreload(
      `import https, { request, get } from "node:https";
      ${DONE}
      const a = request({
        hostname: "api-m.sandbox.paypal.com",
        port: 443,
        path: "/v1/oauth2/token?probe=1",
        method: "POST",
      });
      a.end("grant_type=client_credentials");
      await done(a);
      const b = https.request(new URL("https://api-m.sandbox.paypal.com/v2/checkout/orders/ORD-1/capture"), { method: "POST" });
      b.end("{}");
      await done(b);
      await done(get("https://api.sandbox.paypal.com/v2/checkout/orders/ORD-1?fields=all"));
      await fetch("https://api-m.sandbox.paypal.com/v2/checkout/orders", { method: "POST", body: '{"intent":"CAPTURE"}' });
      await fetch(new Request("https://api-m.sandbox.paypal.com/v1/billing/plans?page=2", { method: "POST", body: "plan" }));`,
      `${origin}/api/paypal`,
    );

    expect(received).toEqual([
      "POST /api/paypal/v1/oauth2/token?probe=1 grant_type=client_credentials",
      "POST /api/paypal/v2/checkout/orders/ORD-1/capture {}",
      "GET /api/paypal/v2/checkout/orders/ORD-1?fields=all",
      'POST /api/paypal/v2/checkout/orders {"intent":"CAPTURE"}',
      "POST /api/paypal/v1/billing/plans?page=2 plan",
    ]);
    // The one line that tells a developer the preload is live, and where to.
    expect(stderr).toContain(`go to ${origin}/api/paypal`);
  });

  it("does not double the separator when PAYPAL_API_BASE ends in a slash", async () => {
    await withPreload(
      `await fetch("https://api-m.sandbox.paypal.com/v2/checkout/orders/ORD-2");`,
      `${origin}/api/paypal/`,
    );

    expect(received).toEqual(["GET /api/paypal/v2/checkout/orders/ORD-2"]);
  });

  it("leaves every other host alone", async () => {
    const { stdout } = await withPreload(
      `import http from "node:http";
      ${DONE}
      await done(http.get("${origin}/not-paypal?x=1"));
      await fetch("${origin}/also-not-paypal");
      const outcome = await fetch("https://127.0.0.1:1/v2/checkout/orders")
        .then(() => "answered", () => "refused");
      console.log(outcome);`,
      `${origin}/api/paypal`,
    );

    // Unprefixed: these reached the stand-in as the addresses they named,
    // and the closed port refused on its own rather than being sent here.
    expect(received).toEqual(["GET /not-paypal?x=1", "GET /also-not-paypal"]);
    expect(stdout.trim()).toBe("refused");
  });

  // The live host is assembled, as tests/unit/no-live-host.test.ts does, so
  // it is never written out in the tree. The startup line is printed only
  // once the wrappers are installed, so its absence means nothing was patched.
  it.each([
    ["a sandbox host", "https://api-m.sandbox.paypal.com"],
    ["a live host", `https://${["api-m", "paypal", "com"].join(".")}`],
  ])(
    "patches nothing when PAYPAL_API_BASE names %s itself",
    async (_, apiBase) => {
      const { stderr } = await withPreload("", apiBase);

      expect(stderr).not.toContain("[paypal-emulator-redirect]");
    },
  );
});
