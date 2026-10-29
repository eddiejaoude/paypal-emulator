import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  envOffline,
  httpRecipe,
} from "@/components/dashboard/connect-snippets";

/**
 * The HTTP flavor on Connect (#1031) is a block a Python, PHP, Java or .NET
 * developer pastes into a terminal, so it is run here the two ways they run
 * it: saved and run as a script, and pasted at an interactive prompt. The
 * `.env` step 1 shows is written to disk, the recipe's own text goes to
 * `bash`, and a stand-in server answers the token exchange and the order the
 * way the emulator does. The real offline PayPal Emulator run (token, then 201, both
 * on API Requests) is recorded on the pull request; what this pins is the
 * request shapes and the guard, since the guard is what keeps an empty base
 * from sending `paypal-emulator-mock` credentials anywhere.
 *
 * Needs `bash`, `curl` and `jq` on PATH, the three tools the recipe names.
 */

interface ShellRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** How the developer runs the block: saved to a file, or pasted at a prompt. */
type Mode = "script" | "paste";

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
 * Writes `env` as the app's `.env` and runs the recipe in that folder.
 *
 * `spawn`, called directly, so the child launch goes through the data dir
 * guard in tests/setup.ts. The environment is the runner's own, inherited
 * so the quarantine data dir comes along, minus the three variables the
 * recipe loads from `.env`: one left in the runner's shell must not stand
 * in for the file. Async rather than `spawnSync` because the stand-in
 * server answers on this process's event loop, which a sync launch blocks.
 *
 * `input` is what reaches the shell's stdin: the block itself when pasted,
 * nothing when run as a script, unless a case pipes something in.
 */
async function runRecipe(
  env: string,
  mode: Mode,
  input = mode === "paste" ? `${httpRecipe(base)}\n` : "",
): Promise<ShellRun> {
  received = [];
  writeFileSync(join(dir, ".env"), env);
  writeFileSync(join(dir, "recipe.sh"), httpRecipe(base));
  const child = spawn(
    "bash",
    mode === "script"
      ? ["recipe.sh"]
      : // A prompt with no rc files, reading the block as typed input.
        ["--norc", "--noprofile", "-i"],
    {
      cwd: dir,
      env: {
        ...process.env,
        PAYPAL_API_BASE: undefined,
        PAYPAL_CLIENT_ID: undefined,
        PAYPAL_CLIENT_SECRET: undefined,
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const closed = Promise.withResolvers<ShellRun>();
  child.on("error", closed.reject);
  child.on("close", (code) => closed.resolve({ code, stdout, stderr }));
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    // Run as a script, the recipe stops at its guard without reading stdin,
    // so the write can race the shell's exit and land EPIPE (#1150). That is
    // the shell's decision to stop reading, and its exit code and output
    // still arrive through `close`, which is what every case asserts. Any
    // other stdin error is real and fails the run. Same rule as `exec` in
    // tests/unit/pre-push-hook.test.ts.
    if (err.code !== "EPIPE") closed.reject(err);
  });
  child.stdin.end(input);
  return closed.promise;
}

/** The `.env` with no `PAYPAL_API_BASE` line at all. */
const unsetEnv = () =>
  envOffline(base)
    .split("\n")
    .filter((line) => !line.startsWith("PAYPAL_API_BASE="))
    .join("\n");

describe("the HTTP recipe on Connect (#1031)", () => {
  it.each<Mode>(["script", "paste"])(
    "exchanges the .env pair for a token, then creates an order with it (%s)",
    async (mode) => {
      const { stdout } = await runRecipe(envOffline(base), mode);

      expect(received.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /api/paypal/v1/oauth2/token",
        "POST /api/paypal/v2/checkout/orders",
      ]);
      const [token, order] = received;
      // Basic auth from the .env pair, and the grant PayPal requires.
      expect(token?.authorization).toBe(
        `Basic ${Buffer.from("paypal-emulator-mock:paypal-emulator-mock").toString("base64")}`,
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
      expect(stdout).toContain("HTTP 201");
    },
  );

  it.each([
    ["empty", () => envOffline("")],
    ["unset", unsetEnv],
  ])(
    "run as a script, stops at the guard with PAYPAL_API_BASE %s and sends nothing",
    async (_case, env) => {
      const run = await runRecipe(env(), "script");
      // bash exits 1 when a `:?` expansion fails in a script, with a message
      // naming the variable and the value to use.
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`PAYPAL_API_BASE: set it to ${base}`);
      expect(received).toEqual([]);
    },
  );

  it("run as a script with input it never reads, stops at the guard and the run still decides on the exit code (#1150)", async () => {
    // The guard case above writes nothing to stdin, and still lost a race in
    // the pre-push gate: the script exited at the guard before the empty
    // write's end reached the pipe, the write landed EPIPE on a stream with
    // no error listener, and Vitest failed a run in which every test passed.
    // A payload past the OS pipe buffer (~64 KiB) loses that race on every
    // run instead of under load: the script never reads stdin, so the buffer
    // fills, the shell exits, and the tail of the write is refused.
    const run = await runRecipe(unsetEnv(), "script", "x".repeat(1_000_000));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`PAYPAL_API_BASE: set it to ${base}`);
    expect(received).toEqual([]);
  });

  it.each([
    ["empty", () => envOffline("")],
    ["unset", unsetEnv],
  ])(
    "pasted at a prompt, stops at the guard with PAYPAL_API_BASE %s and runs no curl",
    async (_case, env) => {
      // At a prompt a failed expansion aborts only the command it is in, so
      // this is what the `&&` list is for: without it the order call ran
      // anyway and curl printed "No host part" after the guard's message.
      const run = await runRecipe(env(), "paste");
      expect(run.stderr).toContain(`PAYPAL_API_BASE: set it to ${base}`);
      expect(run.stderr).not.toContain("curl:");
      expect(run.stdout).not.toContain("HTTP ");
      expect(received).toEqual([]);
    },
  );

  it("has no quote character in a comment line, so a default macOS zsh can take the paste", () => {
    // zsh ships with `interactivecomments` off, so at its prompt a `#` line
    // is a command, and a quote in it opens a string that swallows the lines
    // after it: an apostrophe in "app's" once ate the guard and the token
    // exchange. A shell with comments on (bash, a script) cannot show that.
    const comments = httpRecipe(base)
      .split("\n")
      .filter((line) => line.trimStart().startsWith("#"));
    expect(comments.length).toBeGreaterThan(0);
    for (const line of comments) expect(line).not.toMatch(/['"`]/);
  });
});
