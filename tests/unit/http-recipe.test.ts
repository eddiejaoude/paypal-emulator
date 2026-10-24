import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  envOffline,
  httpRecipe,
} from "@/components/dashboard/connect-snippets";

/**
 * The HTTP flavor on Connect (#1031) is a block a Python, PHP, Java or .NET
 * developer pastes into a terminal, so it is run here the way they run it:
 * the `.env` step 1 shows is written to disk, the recipe's own text goes to
 * `bash`, and a stand-in server answers the token exchange and the order the
 * way the emulator does. The real offline Studio run (token, then 201, both
 * on API Requests) is recorded on the pull request; what this pins is the
 * request shapes and the guard, since the guard is what keeps an empty base
 * from sending `studio-mock` credentials anywhere.
 *
 * Needs `bash`, `curl` and `jq` on PATH, the three tools the recipe names.
 */

const run = promisify(execFile);

interface Received {
  method: string;
  url: string;
  authorization: string;
  body: string;
}

let server: Server;
let base = "";
let received: Received[] = [];
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "http-recipe-"));
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      received.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization ?? "",
        body,
      });
      res.setHeader("Content-Type", "application/json");
      if (req.url?.endsWith("/v1/oauth2/token")) {
        res.end(JSON.stringify({ access_token: "A21AA-stand-in" }));
        return;
      }
      res.statusCode = 201;
      res.end(JSON.stringify({ id: "ORDER-STAND-IN", status: "CREATED" }));
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("stand-in server has no TCP address");
  }
  base = `http://127.0.0.1:${address.port}/api/paypal`;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Writes `env` as the app's `.env` and runs the recipe in that folder with
 * nothing inherited but PATH, so a PAYPAL_API_BASE in the test runner's own
 * environment cannot stand in for the one the recipe is meant to load.
 */
async function runRecipe(env: string) {
  received = [];
  writeFileSync(join(dir, ".env"), env);
  return run("bash", ["-c", httpRecipe(base)], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", NODE_ENV: process.env.NODE_ENV },
  });
}

describe("the HTTP recipe on Connect (#1031)", () => {
  it("exchanges the .env pair for a token, then creates an order with it", async () => {
    const { stdout } = await runRecipe(envOffline(base));

    expect(received.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /api/paypal/v1/oauth2/token",
      "POST /api/paypal/v2/checkout/orders",
    ]);
    const [token, order] = received;
    // Basic auth from the .env pair, and the grant PayPal requires.
    expect(token?.authorization).toBe(
      `Basic ${Buffer.from("studio-mock:studio-mock").toString("base64")}`,
    );
    expect(token?.body).toBe("grant_type=client_credentials");
    // The token jq read out of the first answer is the one the order sends.
    expect(order?.authorization).toBe("Bearer A21AA-stand-in");
    expect(JSON.parse(order?.body ?? "")).toEqual({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }],
    });
    // What the developer sees: the order's id, then the status line.
    expect(stdout).toContain('"id":"ORDER-STAND-IN"');
    expect(stdout.trimEnd().endsWith("HTTP 201")).toBe(true);
  });

  it.each([
    ["empty", envOffline("")],
    [
      "unset",
      envOffline(base)
        .split("\n")
        .filter((line) => !line.startsWith("PAYPAL_API_BASE="))
        .join("\n"),
    ],
  ])(
    "stops at the guard with PAYPAL_API_BASE %s, and sends nothing",
    async (_case, env) => {
      const failed = await runRecipe(env).then(
        () => null,
        (error: unknown) => error,
      );
      // A non-zero exit (bash uses 127 for a `:?` failure, zsh 1), with a
      // message naming the variable and the value to use.
      expect(failed).toMatchObject({
        code: expect.any(Number),
        stderr: expect.stringContaining(`PAYPAL_API_BASE: set it to ${base}`),
      });
      expect(received).toEqual([]);
    },
  );
});
