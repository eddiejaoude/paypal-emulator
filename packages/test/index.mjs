/**
 * @paypal-emulator/test: run PayPal Emulator from a test suite (#1201).
 *
 * `start()` boots an isolated PayPal Emulator (its own port, its own fresh
 * data directory) from this checkout's production build and answers a
 * handle to it; `connect()` answers the same handle for one that is already
 * running. Either way, every method is one loopback HTTP call: a control
 * route under /api/paypal-emulator/ (app/docs/control-api/page.mdx), the
 * emulator's own buyer-approval leg, or the signing certificate a delivery
 * names. Nothing here imports PayPal Emulator's code, and nothing shells out
 * to a command line tool: the only process it starts is `next start`
 * (./server.mjs).
 */

import { X509Certificate, verify } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";
import {
  BOOT_TIMEOUT_MS,
  freePort,
  isPortFree,
  paypalEmulatorEnv,
  spawnPayPalEmulator,
} from "./server.mjs";

/** This package's name, as a project that installs it imports it. */
const PACKAGE_NAME = "@paypal-emulator/test";

/** Lines of server output a boot failure quotes. */
const LOG_LINES_SHOWN = 40;
/**
 * The longest one call to PayPal Emulator may take. A fire waits for the
 * handler it delivers to, which PayPal Emulator itself gives five seconds.
 */
const REQUEST_TIMEOUT_MS = 30_000;
/** How long `waitForWebhook` waits when the caller names no timeout. */
const WAIT_FOR_WEBHOOK_MS = 5_000;
/** Pause between two reads of the deliveries list. */
const POLL_INTERVAL_MS = 100;
/** The algorithm PayPal signs deliveries with, as `PAYPAL-AUTH-ALGO` says it. */
const AUTH_ALGO = "SHA256withRSA";

/**
 * What a call to PayPal Emulator failed with: its own sentence as the
 * message, plus the HTTP status and the refusal's `name` when it answered
 * one, so a test can branch on them.
 */
export class PayPalEmulatorError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number | null; code?: string | null; cause?: unknown }} [details]
   */
  constructor(message, { status = null, code = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PayPalEmulatorError";
    /** The HTTP status PayPal Emulator answered, or null when it did not answer. */
    this.status = status;
    /** The `name` of PayPal Emulator's refusal, such as `RESOURCE_NOT_FOUND`. */
    this.code = code;
  }
}

/** @typedef {{ kill: () => void; stop: () => Promise<void> }} RunningServer */

/** The signals a test runner or a terminal ends a run with. */
const STOP_SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM"]);

/**
 * Every server `start()` booted that has not stopped yet. One `exit`
 * listener and one listener per signal serve them all, added with the first
 * and removed with the last: a listener per server would pass Node's limit
 * of ten at the eleventh live one, and print a warning.
 *
 * @type {Set<RunningServer>}
 */
const running = new Set();

/** @param {RunningServer} server */
function track(server) {
  if (running.size === 0) {
    process.on("exit", killRunning);
    // First in line, so the clean-up below has removed this listener before
    // any other listener for the signal counts how many are left.
    for (const signal of STOP_SIGNALS)
      process.prependListener(signal, stopRunning);
  }
  running.add(server);
}

/** @param {RunningServer} server */
function untrack(server) {
  running.delete(server);
  if (running.size === 0) unlisten();
}

function unlisten() {
  process.removeListener("exit", killRunning);
  for (const signal of STOP_SIGNALS) {
    process.removeListener(signal, stopRunning);
  }
}

/**
 * A test process that ends without calling stop() must not leave a server
 * listening or a data directory on disk. `exit` listeners run
 * synchronously, so this kills rather than waits.
 */
function killRunning() {
  for (const server of running) server.kill();
}

/**
 * A signal ends a process without `exit`, so it gets its own listener. It
 * cleans up synchronously, as on `exit`: every server killed, its data
 * directory removed, and this module's listeners gone before it returns.
 * Then it raises the signal again only if no listener is left, so the
 * process ends the way it would have. Otherwise the listeners still to run
 * see a process without this one and decide as they would have. A listener
 * that waited, or that stayed while deciding, would leave one that defers
 * to "any other listener" (signal-exit's) waiting on this one forever.
 *
 * @param {NodeJS.Signals} signal
 */
function stopRunning(signal) {
  killRunning();
  running.clear();
  unlisten();
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

/**
 * Start an isolated PayPal Emulator and wait until it is ready.
 *
 * @param {import("./index.d.mts").StartOptions} [options]
 * @returns {Promise<import("./index.d.mts").Emulator>}
 */
export async function start(options = {}) {
  const timeoutMs = checkedTimeout(
    "start()",
    options.timeoutMs,
    BOOT_TIMEOUT_MS,
  );
  if (options.port !== undefined && !isPort(options.port)) {
    throw new TypeError(
      `start() was given port ${String(options.port)}: pass a whole number from 1 to 65535, or leave port out for a free one.`,
    );
  }
  if (options.forwardUrl !== undefined && !isHttpUrl(options.forwardUrl)) {
    throw new TypeError(
      `start() was given forwardUrl ${JSON.stringify(options.forwardUrl)}: pass your webhook handler's http:// or https:// URL.`,
    );
  }
  const root = resolve(options.root ?? checkoutRoot());
  if (!existsSync(join(root, ".next", "BUILD_ID"))) {
    throw new Error(
      `No PayPal Emulator build found in ${root}. Run npm run build there, then call start() again.`,
    );
  }

  if (options.port !== undefined && !(await isPortFree(options.port))) {
    throw new PayPalEmulatorError(
      `Port ${options.port} on 127.0.0.1 is already in use, so start() did not start PayPal Emulator there. Stop what is listening on it, or leave port out to get a free one.`,
    );
  }

  const port = options.port ?? (await freePort());
  // A caller's directory is theirs to keep; a fresh one is this call's, and
  // stop() removes it.
  const ownsDataDir = options.dataDir === undefined;
  const dataDir =
    options.dataDir === undefined
      ? mkdtempSync(join(tmpdir(), "paypal-emulator-test-"))
      : // Against the caller's directory, not the server's: `next start`
        // runs in the checkout, where a relative path would land.
        resolve(options.dataDir);

  const server = spawnPayPalEmulator({
    root,
    port,
    env: {
      ...paypalEmulatorEnv(process.env, { port, dataDir, sandbox: false }),
      // `next start` serves a production build. PayPal Emulator answers its
      // test-only routes outside production, or with PAYPAL_EMULATOR_E2E=1
      // (lib/e2e-only.ts), and a test runner's NODE_ENV=test or its own E2E
      // flag would reach the child otherwise.
      NODE_ENV: "production",
      PAYPAL_EMULATOR_E2E: "",
      // Blank unless asked for, so a forward target in the checkout's own
      // .env.local never receives a test's deliveries.
      PAYPAL_EMULATOR_FORWARD_URL: options.forwardUrl ?? "",
    },
  });
  const removeDataDir = () => {
    if (ownsDataDir) rmSync(dataDir, { recursive: true, force: true });
  };
  /** @type {Promise<void> | undefined} */
  let stopping;
  /** @type {RunningServer} */
  const tracked = {
    kill: () => {
      server.kill();
      removeDataDir();
    },
    stop: () =>
      (stopping ??= (async () => {
        await server.stop();
        removeDataDir();
        untrack(tracked);
      })()),
  };
  track(tracked);
  const { stop } = tracked;

  const problem = await server.waitUntilReady(timeoutMs);
  if (problem) {
    const lines = server.lastLines(LOG_LINES_SHOWN);
    await stop();
    throw new PayPalEmulatorError(
      `PayPal Emulator on port ${port} did not become ready: ${problem} ` +
        (lines.length > 0
          ? `Last lines of its output:\n${lines.map((line) => `  ${line}`).join("\n")}`
          : "It wrote no output."),
    );
  }

  const client = clientFor(server.baseUrl);
  let wiring;
  try {
    wiring = await client.wiring();
  } catch (err) {
    await stop();
    throw err;
  }
  return {
    ...client.methods,
    baseUrl: server.baseUrl,
    apiBase: wiring.proxyBaseUrl,
    webhookId: wiring.webhookId,
    port,
    dataDir,
    stop,
  };
}

/**
 * A handle to a PayPal Emulator that is already running, such as one a
 * Playwright `webServer` started. Nothing is called until a method is.
 *
 * @param {string | URL} baseUrl
 * @returns {import("./index.d.mts").EmulatorClient}
 */
export function connect(baseUrl) {
  const url = URL.canParse(String(baseUrl)) ? new URL(String(baseUrl)) : null;
  if (!url || !isLoopbackHttpUrl(url)) {
    throw new TypeError(
      `connect() was given ${JSON.stringify(String(baseUrl))}: pass the http:// address PayPal Emulator answers on this machine, such as http://127.0.0.1:2999.`,
    );
  }
  return { ...clientFor(url.origin).methods, baseUrl: url.origin };
}

/**
 * The methods every handle shares, bound to one PayPal Emulator origin, and
 * the wiring read they lean on.
 *
 * @param {string} origin
 */
function clientFor(origin) {
  /** @type {Promise<import("./index.d.mts").Wiring> | undefined} */
  let wiringRead;
  // Read once per handle: the wiring names the emulator's own base URL and
  // signing certificate, which a running PayPal Emulator never changes. A
  // failed read is not kept, so the next call asks again.
  const wiring = () =>
    (wiringRead ??= call(`${origin}/api/paypal-emulator/wiring`).catch(
      (err) => {
        wiringRead = undefined;
        throw err;
      },
    ));
  /** @type {Map<string, Promise<string>>} */
  const certificates = new Map();

  /** @param {string} path */
  const control = (path) => `${origin}/api/paypal-emulator/${path}`;

  return {
    wiring,
    methods: {
      /** @param {{ seed?: "samples" | "none" }} [options] */
      async reset(options = {}) {
        const query =
          options.seed === undefined
            ? ""
            : `?${new URLSearchParams({ seed: options.seed })}`;
        return call(control(`reset${query}`), { method: "POST" });
      },

      /**
       * @param {string} eventType
       * @param {{ id: string; type: "order" | "subscription" }} [resource]
       */
      async trigger(eventType, resource) {
        return call(control("webhooks/fire"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            resource === undefined ? { eventType } : { eventType, resource },
          ),
        });
      },

      /** @param {import("./index.d.mts").WaitForWebhookQuery} [query] */
      async waitForWebhook(query = {}) {
        const timeoutMs = checkedTimeout(
          "waitForWebhook()",
          query.timeoutMs,
          WAIT_FOR_WEBHOOK_MS,
        );
        const params = new URLSearchParams({ limit: "1" });
        if (query.type !== undefined) params.set("type", query.type);
        if (query.resourceId !== undefined) {
          params.set("resource", query.resourceId);
        }
        const since =
          query.since instanceof Date ? query.since.toISOString() : query.since;
        if (since !== undefined) params.set("since", since);

        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const page = await call(control(`webhooks?${params}`));
          const [delivery] = page.events;
          if (delivery) return delivery;
          if (Date.now() >= deadline) {
            throw new PayPalEmulatorError(
              `No webhook delivery${query.type ? ` of ${query.type}` : ""}` +
                `${query.resourceId ? ` for ${query.resourceId}` : ""}` +
                `${since ? ` stored since ${since}` : ""} arrived within ` +
                `${timeoutMs} ms. PayPal Emulator lists a delivery as soon as ` +
                "it fires one, with or without a forward target, so check " +
                "that something fired it: a capture, trigger(), or the Test Lab.",
            );
          }
          await delay(POLL_INTERVAL_MS);
        }
      },

      /** @param {string} orderId */
      async approveOrder(orderId) {
        const { emulatorBaseUrl } = await wiring();
        // The emulator's own approve leg: a caller that does not ask for
        // HTML is a script, and the order is approved at once
        // (lib/emulator/handlers/approve.ts).
        const answer = await call(
          `${loopbackBase(emulatorBaseUrl)}/approve?${new URLSearchParams({ token: orderId })}`,
          { headers: { accept: "application/json" } },
        );
        return answer.message;
      },

      /**
       * @param {string} body
       * @param {{ webhookId?: string }} [options]
       */
      async signWebhook(body, options = {}) {
        checkedBody("signWebhook()", body);
        const answer = await call(control("webhooks/sign"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            options.webhookId === undefined
              ? { body }
              : { body, webhookId: options.webhookId },
          ),
        });
        return answer.headers;
      },

      /**
       * PayPal's self-verification, against this PayPal Emulator's signing
       * certificate: SHA256withRSA over
       * `transmission_id|transmission_time|webhook_id|crc32(body)`.
       * https://developer.paypal.com/api/rest/webhooks/rest/#link-selfverificationmethod
       *
       * @param {Headers | Record<string, string>} headers
       * @param {string} body
       * @param {{ webhookId?: string }} [options]
       */
      async verifyWebhook(headers, body, options = {}) {
        checkedBody("verifyWebhook()", body);
        const received = new Headers(headers);
        const transmissionId = received.get("paypal-transmission-id");
        const transmissionTime = received.get("paypal-transmission-time");
        const signature = received.get("paypal-transmission-sig");
        const certUrl = received.get("paypal-cert-url");
        // The id your handler is configured with. PayPal Emulator states the
        // one it signed with on every delivery, and that header cannot make
        // a forgery pass: the id is inside the signature.
        const webhookId =
          options.webhookId ?? received.get("x-paypal-emulator-webhook-id");
        // A delivery missing any part of what PayPal signs has not been
        // verified, and must not look as if it had.
        if (
          !transmissionId ||
          !transmissionTime ||
          !signature ||
          !certUrl ||
          !webhookId ||
          received.get("paypal-auth-algo") !== AUTH_ALGO
        ) {
          return false;
        }
        // Only this PayPal Emulator's own certificate can answer for a
        // delivery it signed, so no other URL is ever fetched.
        if (certUrl !== (await wiring()).certUrl) return false;
        let pem = certificates.get(certUrl);
        if (!pem) {
          pem = text(certUrl);
          certificates.set(certUrl, pem);
          pem.catch(() => certificates.delete(certUrl));
        }
        const signed = `${transmissionId}|${transmissionTime}|${webhookId}|${crc32(Buffer.from(body, "utf8"))}`;
        try {
          return verify(
            "sha256",
            Buffer.from(signed, "utf8"),
            new X509Certificate(await pem).publicKey,
            Buffer.from(signature, "base64"),
          );
        } catch (err) {
          // A signature that is not one (the wrong length, not base64) is an
          // answer, not an error: the header is whatever the caller sent.
          if (err instanceof PayPalEmulatorError) throw err;
          return false;
        }
      },
    },
  };
}

/**
 * One JSON call to PayPal Emulator. Anything but a 2xx rejects with
 * PayPal Emulator's own sentence; every refusal it sends carries one.
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
async function call(url, init = {}) {
  const res = await send(url, init);
  const raw = await res.text();
  let body;
  try {
    body = raw === "" ? null : JSON.parse(raw);
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new PayPalEmulatorError(
      typeof body?.message === "string" && body.message !== ""
        ? body.message
        : `PayPal Emulator answered HTTP ${res.status} to ${init.method ?? "GET"} ${new URL(url).pathname}.`,
      {
        status: res.status,
        code: typeof body?.name === "string" ? body.name : null,
      },
    );
  }
  if (body === null || typeof body !== "object") {
    throw new PayPalEmulatorError(
      `PayPal Emulator answered ${init.method ?? "GET"} ${new URL(url).pathname} with a body that is not JSON.`,
      { status: res.status },
    );
  }
  return body;
}

/**
 * A plain-text GET, for the signing certificate.
 *
 * @param {string} url
 */
async function text(url) {
  const res = await send(url, {});
  if (!res.ok) {
    throw new PayPalEmulatorError(
      `PayPal Emulator answered HTTP ${res.status} for its signing certificate at ${url}.`,
      { status: res.status },
    );
  }
  return res.text();
}

/**
 * @param {string} url
 * @param {RequestInit} init
 */
async function send(url, init) {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const reason =
      err instanceof Error && err.name === "TimeoutError"
        ? `no answer within ${REQUEST_TIMEOUT_MS / 1000} s`
        : err instanceof Error
          ? (err.cause?.code ?? err.message)
          : String(err);
    throw new PayPalEmulatorError(
      `PayPal Emulator did not answer at ${new URL(url).origin} (${reason}). Check that it is running there.`,
      { cause: err },
    );
  }
}

/**
 * The PayPal Emulator checkout this package belongs to: packages/test sits
 * two levels below it. Found the way the caller's own `import` finds the
 * package, from its working directory, and through a linked install to the
 * package's real directory, which is inside the checkout.
 *
 * Not from `import.meta.url`, which would be shorter: Playwright compiles a
 * test's imports to CommonJS when they live outside node_modules, as a
 * linked package's do, and CommonJS cannot compile `import.meta`
 * (e2e/support/routes.ts records the same constraint).
 */
function checkoutRoot() {
  let entry;
  try {
    entry = createRequire(join(process.cwd(), "package.json")).resolve(
      PACKAGE_NAME,
    );
  } catch (err) {
    throw new Error(
      `start() could not find ${PACKAGE_NAME} from ${process.cwd()}, so it does not know which PayPal Emulator checkout to start. Run the tests from the project that installs it, or pass root: the path of your PayPal Emulator checkout.`,
      { cause: err },
    );
  }
  return resolve(dirname(realpathSync(entry)), "..", "..");
}

/**
 * `value` checked as a timeout in milliseconds, or `fallback` when absent.
 *
 * @param {string} where
 * @param {unknown} value
 * @param {number} fallback
 */
function checkedTimeout(where, value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(
      `${where} was given timeoutMs ${String(value)}: pass a number of milliseconds, 0 or more.`,
    );
  }
  return value;
}

/**
 * @param {string} where
 * @param {unknown} body
 */
function checkedBody(where, body) {
  if (typeof body !== "string") {
    throw new TypeError(
      `${where} takes the delivery body as the exact string that is sent: JSON.stringify the event once, and send that same string.`,
    );
  }
}

/** @param {unknown} value */
function isPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

/** @param {string} value */
function isHttpUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === "http:" || protocol === "https:";
}

/**
 * Plain http on this machine, with no credentials in it: the only address a
 * test is meant to reach PayPal Emulator on.
 *
 * @param {URL} url
 */
function isLoopbackHttpUrl(url) {
  return (
    url.protocol === "http:" &&
    url.username === "" &&
    url.password === "" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

/**
 * An address PayPal Emulator answered with, refused unless it is loopback:
 * a wiring that named another host would send the next call off this
 * machine.
 *
 * @param {string} base
 */
function loopbackBase(base) {
  if (!URL.canParse(base) || !isLoopbackHttpUrl(new URL(base))) {
    throw new PayPalEmulatorError(
      `PayPal Emulator named ${base} as its emulator address, which is not on this machine, so the call was not made.`,
    );
  }
  return base.replace(/\/+$/, "");
}
