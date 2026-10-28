/**
 * e2e/support/frozen-clock.cjs moves its instant in exactly one way: forward,
 * by the whole number of milliseconds a test asks for (#990). Everything
 * else must leave it where it was, because a clock that drifted on a bad
 * request would turn a visual baseline or an evidence pair into a picture of
 * a different instant, and nothing would fail.
 *
 * Exercised in a child process with the file preloaded the way every frozen
 * PayPal Emulator server gets it (`--require`), because loading it here would freeze
 * `Date` for the test runner itself. The child is a bare `http` server that
 * reports what its clock reads, so a pass-through request proves the advance
 * reached `Date.now()` and `new Date()` alike.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { FROZEN_CLOCK_ADVANCE_PATH } from "@/e2e/support/pr-evidence";

const FROZEN_NOW = "2026-06-16T14:23:45.000Z";

const SERVER = `
const server = require("node:http").createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ now: Date.now(), date: new Date().toISOString(), url: request.url }));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

let child: ChildProcess;
let origin: string;

beforeAll(async () => {
  child = spawn(
    process.execPath,
    [
      "--require",
      resolve(__dirname, "../../e2e/support/frozen-clock.cjs"),
      "-e",
      SERVER,
    ],
    {
      env: { ...process.env, PAYPAL_EMULATOR_FROZEN_NOW: FROZEN_NOW },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  if (!child.stdout) throw new Error("frozen-clock child has no stdout pipe");
  // Raced against exit, so a preload that throws on boot fails here with its
  // exit code instead of as a hook timeout (its reason is on stderr above).
  const [chunk] = (await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(([code]) => {
      throw new Error(
        `frozen-clock child exited with ${String(code)} before listening`,
      );
    }),
  ])) as [Buffer];
  origin = `http://127.0.0.1:${chunk.toString().trim()}`;
});

afterAll(() => {
  child.kill();
});

/** What the child's clock reads, through an ordinary request. */
async function serverClock(): Promise<{ now: number; date: string }> {
  const response = await fetch(`${origin}/anything`);
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("now" in body) ||
    !("date" in body) ||
    typeof body.now !== "number" ||
    typeof body.date !== "string"
  ) {
    throw new Error(`unexpected clock reading ${JSON.stringify(body)}`);
  }
  return { now: body.now, date: body.date };
}

function advance(ms: string, method = "POST"): Promise<Response> {
  return fetch(`${origin}${FROZEN_CLOCK_ADVANCE_PATH}?ms=${ms}`, { method });
}

/**
 * A one-second advance carrying `headers`, through node:http rather than
 * fetch so Host is sent exactly as given. Resolves with the status code.
 */
function advanceWith(headers: Record<string, string>): Promise<number> {
  const {
    promise,
    resolve: answered,
    reject,
  } = Promise.withResolvers<number>();
  const request = httpRequest(
    `${origin}${FROZEN_CLOCK_ADVANCE_PATH}?ms=1000`,
    { method: "POST", headers },
    (response) => {
      response.resume();
      answered(response.statusCode ?? 0);
    },
  );
  request.on("error", reject);
  request.end();
  return promise;
}

describe("frozen-clock advance", () => {
  it("holds the instant still until asked", async () => {
    const first = await serverClock();
    const second = await serverClock();
    expect(first).toEqual({ now: Date.parse(FROZEN_NOW), date: FROZEN_NOW });
    expect(second).toEqual(first);
  });

  it("moves the instant forward by the milliseconds asked for, and answers with it", async () => {
    const before = await serverClock();
    const response = await advance("1000");
    expect(response.status).toBe(200);
    const expected = new Date(before.now + 1_000).toISOString();
    expect(await response.json()).toEqual({ now: expected });
    expect(await serverClock()).toEqual({
      now: before.now + 1_000,
      date: expected,
    });
  });

  it("moves by the smallest step, one millisecond", async () => {
    const before = await serverClock();
    expect((await advance("1")).status).toBe(200);
    expect((await serverClock()).now).toBe(before.now + 1);
  });

  it.each([
    ["zero", "0"],
    ["negative", "-1000"],
    ["fractional", "1.5"],
    ["exponent", "1e3"],
    ["not a number", "soon"],
    ["empty", ""],
    ["unsafe integer", "99999999999999999"],
    // A safe integer, but past the last instant Date can hold (8.64e15).
    ["past the end of Date", "8640000000000000"],
  ])("refuses a %s step with 400 and leaves the instant", async (_, ms) => {
    const before = await serverClock();
    expect((await advance(ms)).status).toBe(400);
    expect(await serverClock()).toEqual(before);
  });

  it("refuses anything but POST with 405 and leaves the instant", async () => {
    const before = await serverClock();
    const response = await advance("1000", "GET");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(await serverClock()).toEqual(before);
  });

  it.each([
    ["a cross-origin page", { origin: "https://evil.example" }],
    ["an unparseable Origin", { origin: "not a url" }],
    ["a non-loopback Host", { host: "paypal-emulator.example" }],
    ["a Cloudflare edge request", { "cf-ray": "8f00000000000000-LHR" }],
    [
      "a tunnel request with a spoofed loopback Host",
      { host: "localhost", "cf-connecting-ip": "203.0.113.7" },
    ],
  ])("refuses %s with 403 and leaves the instant", async (_, headers) => {
    const before = await serverClock();
    expect(await advanceWith(headers)).toBe(403);
    expect(await serverClock()).toEqual(before);
  });

  it("accepts a loopback Origin and Host, the way a local page or test sends them", async () => {
    const before = await serverClock();
    expect(
      await advanceWith({
        host: "localhost:3000",
        origin: "http://localhost:3000",
      }),
    ).toBe(200);
    expect((await serverClock()).now).toBe(before.now + 1_000);
  });

  it("passes every other path to the server untouched", async () => {
    const response = await fetch(`${origin}/__frozen-clock/advanced?ms=5`);
    expect(await response.json()).toMatchObject({
      url: "/__frozen-clock/advanced?ms=5",
    });
  });
});
