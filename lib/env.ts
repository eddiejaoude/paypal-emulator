import "server-only";

import type { PayPalEmulatorMode } from "@/lib/mode-copy";
import { resolveDbEnv, storedForwardUrlSync } from "@/lib/state-store";
import { isLocalOrigin } from "@/lib/request-origin";
import { resolveUnverifiedForwardOverride } from "@/lib/webhook-policy";

/**
 * The port PayPal Emulator runs on when nothing says otherwise: the `-p 2999` the npm
 * scripts pass, and the one place the number is written down in code.
 */
const DEFAULT_PORT = "2999";

/** A TCP port as digits only: anything else could rewrite the URL around it. */
const PORT_PATTERN = /^\d{1,5}$/;
const MAX_PORT = 65_535;

/**
 * The port PayPal Emulator is bound to, read per call.
 *
 * `next dev` and `next start` write the port they are listening on to
 * `process.env.PORT` inside the server's `listening` handler ("expose it to
 * render workers", node_modules/next/dist/server/lib/start-server.js), and
 * the same handler only then prepares the app and runs `register()`. So
 * every route handler, server component, server action and the startup
 * wiring block (instrumentation.ts, lib/startup-wiring.ts) reads the bound
 * port: checked under both commands with `-p 4000`, where all four logged
 * 4000 in one pid (#1037,
 * https://github.com/eddiejaoude/paypal-emulator/issues/1037#issuecomment-6382374914).
 * The value is the port actually bound, so `-p` decides it and a PORT line
 * in .env.local changes nothing. A PayPal Emulator started on another port therefore
 * names and dials that port, with no second setting to keep in step. Unset
 * or blank (a unit test, a script outside Next) falls back to the default.
 *
 * Fenced like PAYPAL_EMULATOR_MOCK_URL (`getMockUrlOverride` below): the answer is
 * spliced into the self-call and public URLs, so a value that is not a port
 * in 1..65535 is ignored with a warning. `80@evil.example` would otherwise
 * turn `http://127.0.0.1:${port}` into a URL whose host is evil.example.
 * Inside Next it cannot happen (Next writes a number), but any other process
 * that imports this module reads whatever its environment holds.
 *
 * Read per call, never captured at load, like every environment answer in
 * this file (check:docs `env-lazy`, #286).
 */
export function getPayPalEmulatorPort(): string {
  const raw = process.env.PORT?.trim();
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!PORT_PATTERN.test(raw) || port < 1 || port > MAX_PORT) {
    warnOnce(
      "invalid-port",
      `[paypal-emulator] Ignoring PORT=${raw}: only a port number from 1 to ` +
        `${MAX_PORT} is accepted, so PayPal Emulator's own URLs cannot be redirected ` +
        `off this machine. Using ${DEFAULT_PORT} instead.`,
    );
    return DEFAULT_PORT;
  }
  return String(port);
}

/**
 * PayPal Emulator's two operating modes:
 *   offline — no credentials are used. PayPal Emulator serves a local PayPal API
 *             emulator backed by seeded sample data, so the developer can
 *             build with no account. On screen it is the **Local emulator**.
 *   sandbox — the active credential profile against PayPal's sandbox. On
 *             screen it is the **PayPal sandbox**.
 *
 * There is no third mode: PayPal Emulator never targets live PayPal, and a process
 * that asks for it is refused at boot (lib/env-flags.ts assertNoLiveIntent).
 *
 * Defined in lib/mode-copy.ts and re-exported here. That module is
 * client-safe, so the Client Components that render the mode share ONE
 * definition with the server that resolves it; this file is `server-only` and
 * could never have been the shared home.
 */
export type { PayPalEmulatorMode };

/**
 * True when PayPal Emulator should run fully offline against the built-in emulator.
 *
 * Offline when the environment forces it (no credentials), OR when the persisted
 * data source is "mock" — so loading sample data behaves exactly like having no
 * credentials, even when real keys are present. Async to preserve the previous
 * (DB-backed) signature; the resolution itself is a synchronous state read.
 */
export async function isOffline(): Promise<boolean> {
  return resolveDbEnv() === "offline";
}

/**
 * Resolve the current operating mode.
 *
 * The mode is the on-screen answer, so it collapses every sandbox PROFILE to
 * the one word "sandbox": which profile is active names a database file
 * (lib/db.ts), and nothing that renders a mode badge or gates a mutation
 * cares which sandbox app it is.
 */
export async function getMode(): Promise<PayPalEmulatorMode> {
  return resolveDbEnv() === "offline" ? "offline" : "sandbox";
}

/**
 * The configured emulator base URL, or null when none is set or the one that
 * is set is not loopback.
 *
 * Same fence, and for the same reason, as PAYPAL_EMULATOR_PAYPAL_API_BASE (see
 * `getApiBaseOverride` below): this value is where PayPal Emulator's own PayPal client
 * points in offline mode, and its origin is the one Connect hands out as the
 * recording proxy for the developer's app. A non-loopback value would send
 * both off this machine, so it is ignored with a warning and the loopback
 * address on the port PayPal Emulator is bound to (`getPayPalEmulatorPort`) is used instead.
 */
function getMockUrlOverride(): string | null {
  const raw = process.env.PAYPAL_EMULATOR_MOCK_URL?.trim();
  if (!raw) return null;
  if (!isLocalOrigin(raw)) {
    warnOnce(
      "remote-mock-url",
      `[paypal-emulator] Ignoring PAYPAL_EMULATOR_MOCK_URL=${raw}: only a loopback address is ` +
        "accepted, so PayPal Emulator's own calls to the local emulator cannot be redirected off this " +
        "machine. Using the default instead.",
    );
    return null;
  }
  return raw;
}

/**
 * The address PayPal Emulator dials itself on, server-side. 127.0.0.1 rather than
 * localhost avoids IPv6 resolution mismatches on a self-call: a name that
 * resolves to ::1 first reaches nothing when the server is listening on IPv4
 * only, and the refusal reads as "PayPal Emulator is down" rather than as the
 * resolution mismatch it is.
 */
const LOOPBACK_HOST = "127.0.0.1";

/**
 * Base URL the local emulator is served from. Used internally by PayPal Emulator's own
 * API client so it dogfoods the exact same endpoints the developer's SDK hits.
 */
export function getMockBaseUrl(): string {
  return (
    getMockUrlOverride() ??
    `http://${LOOPBACK_HOST}:${getPayPalEmulatorPort()}/api/mock`
  );
}

/** Emulator URL for its HATEOAS links; Connect and the target card hand out the proxy (#1016, #1044). */
export function getMockPublicUrl(): string {
  return (
    getMockUrlOverride() ??
    `http://localhost:${getPayPalEmulatorPort()}/api/mock`
  );
}

/** PayPal Emulator's buyer-approval interstitial (app/approve/page.tsx). */
const APPROVE_PATH = "/approve";

/**
 * PayPal Emulator's own origin, as the developer reaches it. Taken from PAYPAL_EMULATOR_MOCK_URL
 * when one is set (it is loopback-fenced above and names the port PayPal Emulator is
 * actually served on), otherwise the port PayPal Emulator is bound to.
 */
export function getPayPalEmulatorOrigin(): string {
  const override = getMockUrlOverride();
  if (override) {
    try {
      return new URL(override).origin;
    } catch {
      // Not parseable — fall through to the default below.
    }
  }
  return `http://localhost:${getPayPalEmulatorPort()}`;
}

/** The path PayPal Emulator's recording proxy answers on, under PayPal Emulator's own origin. */
const PROXY_PATH = "/api/paypal";

/**
 * The URL a developer points `PAYPAL_API_BASE` at: PayPal Emulator's recording proxy
 * (app/api/paypal/[...path]/route.ts).
 *
 * One base URL for every mode, which is the proxy's whole promise — it
 * follows PayPal Emulator's own API target, so switching between the local emulator
 * and the PayPal sandbox never changes the application's configuration.
 *
 * The one place this URL is composed. The guided journey's connect step, the
 * Connect wizard and the docs all say the same sentence to the developer, and
 * a second copy of it is how one of them ends up naming a port PayPal Emulator is not
 * served on (#444).
 */
export function getProxyBaseUrl(): string {
  return `${getPayPalEmulatorOrigin()}${PROXY_PATH}`;
}

/**
 * The application_context URLs PayPal Emulator sends with a subscription create — where
 * PayPal returns the buyer after they approve or cancel.
 *
 * PayPal Emulator's own /approve route, absolutely qualified: it is the surface that
 * already speaks about an approval (the emulator hands out the same path, and
 * reviseSubscriber links to it), so the return leg lands back in PayPal Emulator
 * instead of on the public internet — the previous https://example.com/return
 * made that leg impossible to follow. PayPal appends its own query
 * (?subscription_id=…&token=…) on the way back; `cancelled=1` is what
 * distinguishes the two landings.
 */
export function getApprovalReturnUrls(): {
  returnUrl: string;
  cancelUrl: string;
} {
  const approve = `${getPayPalEmulatorOrigin()}${APPROVE_PATH}`;
  return { returnUrl: approve, cancelUrl: `${approve}?cancelled=1` };
}

/**
 * Returns the base API URL for the current mode. In offline mode this points at
 * the local emulator so no network or PayPal account is required. Async
 * because offline detection consults the persisted data-source flag.
 */
export async function getApiBase(): Promise<string> {
  if (await isOffline()) return getMockBaseUrl();
  const override = getApiBaseOverride();
  if (override) return override;
  return "https://api-m.sandbox.paypal.com";
}

/**
 * The sandbox base independent of the active API target. All-profile work uses
 * it so a check cannot be redirected to the emulator merely because another
 * tab changed the dashboard target. The loopback test seam remains honored.
 */
export function getSandboxApiBase(): string {
  return getApiBaseOverride() ?? "https://api-m.sandbox.paypal.com";
}

/**
 * Deliberate test seam: point PayPal Emulator's PayPal client at a local stand-in.
 *
 * Webhook signature verification is a security path, and the only way to
 * exercise its SUCCESS / FAILURE / no-answer branches end-to-end is to
 * control what PayPal replies. This exists for that, and is fenced so it can
 * never become a production bypass:
 *
 *   • environment variable only — a browser session, or anything that reaches
 *     PayPal Emulator's unauthenticated UI, can never set it;
 *   • LOOPBACK ONLY — the value must resolve to this machine, so it cannot
 *     redirect PayPal Emulator's credentialed calls to somebody else's host.
 */
export function getApiBaseOverride(): string | null {
  const raw = process.env.PAYPAL_EMULATOR_PAYPAL_API_BASE?.trim();
  if (!raw) return null;
  if (!isLocalOrigin(raw)) {
    warnOnce(
      "remote-api-base-override",
      `[paypal-emulator] Ignoring PAYPAL_EMULATOR_PAYPAL_API_BASE=${raw}: only a loopback ` +
        "address is accepted, so credentialed calls cannot be redirected off " +
        "this machine.",
    );
    return null;
  }
  warnOnce(
    "api-base-override",
    `[paypal-emulator] PAYPAL_EMULATOR_PAYPAL_API_BASE=${raw}: PayPal API calls (including ` +
      "webhook signature verification) go to that local stand-in, not to " +
      "PayPal. For testing only.",
  );
  return raw.replace(/\/+$/, "");
}

/**
 * Log a given warning once per process, so a per-request check stays quiet.
 *
 * Exported for the same reason the override check above uses it: a fallback
 * the developer needs to know about (an ignored override, a catalog file that
 * wouldn't evaluate) must say so exactly once, not on every render.
 */
const warned = new Set<string>();
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/** Where the forward target in effect came from. */
export type ForwardUrlSource = "env" | "settings";

/** Longest forward target Settings stores. */
export const MAX_FORWARD_URL_LENGTH = 2048;

/**
 * Why `value` cannot be stored as the forward target from Settings, or null
 * when it can (#1015). The sentence is the refusal the field shows, so each
 * one says what to do instead.
 *
 * LOOPBACK ONLY, on the fixed allowlist `isLocalOrigin` keeps: the same fence
 * PAYPAL_EMULATOR_MOCK_URL and PAYPAL_EMULATOR_PAYPAL_API_BASE sit behind above. A browser
 * session must not be able to send PayPal Emulator's deliveries, which can carry payer
 * details, off this machine. A LAN or container host stays possible through
 * PAYPAL_EMULATOR_FORWARD_URL, which only whoever starts the process can set.
 *
 * "" is not judged here: it is how a caller asks to clear the target. Only
 * a value with something in it is a URL to check, and whitespace is refused
 * rather than trimmed, so a field holding only spaces can never clear the
 * target by accident.
 */
export function forwardTargetProblem(value: string): string | null {
  if (value.trim() === "") {
    return "That field holds only spaces. Enter your handler's URL, or use Clear target to stop forwarding.";
  }
  if (/\s/.test(value)) {
    return "A URL cannot contain spaces. Remove them and save again.";
  }
  if (value.length > MAX_FORWARD_URL_LENGTH) {
    return `Keep the URL to ${MAX_FORWARD_URL_LENGTH} characters or fewer.`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "PayPal Emulator cannot read that as a URL. Enter the full address, for example http://localhost:3000/api/webhooks/paypal.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "PayPal Emulator delivers webhooks over HTTP, so the URL has to start with http:// or https://.";
  }
  if (!isLocalOrigin(value)) {
    return `Settings only forwards to this machine: localhost, 127.0.0.1 or [::1]. To forward to ${url.hostname}, set PAYPAL_EMULATOR_FORWARD_URL in PayPal Emulator's environment and restart PayPal Emulator.`;
  }
  return null;
}

/**
 * The forward target in effect and where it came from, or null when none is.
 *
 * PAYPAL_EMULATOR_FORWARD_URL wins whenever it is set: whoever starts the process has
 * the last word, the way PAYPAL_EMULATOR_OFFLINE=1 outranks the sidebar's API target.
 * Set but empty counts as unset, as it always has (`hasForwardUrl` read it
 * with `!!`), which is what lets the e2e servers write `PAYPAL_EMULATOR_FORWARD_URL:
 * ""` to mean "no target". Otherwise the target saved in Settings, read from
 * .paypal-emulator/state.json on every call, so a save reaches the next delivery with
 * no restart.
 *
 * The stored value is checked again on the way out. Settings only ever
 * writes a loopback URL, but state.json is a file, and a value that did not
 * come through that check must not become a delivery target either.
 */
export function forwardUrlSetting(): {
  url: string;
  source: ForwardUrlSource;
} | null {
  const fromEnv = process.env.PAYPAL_EMULATOR_FORWARD_URL;
  if (fromEnv) return { url: fromEnv, source: "env" };
  const stored = storedForwardUrlSync();
  if (!stored) return null;
  const problem = forwardTargetProblem(stored);
  if (problem) {
    warnOnce(
      "stored-forward-url-refused",
      `[paypal-emulator] Ignoring the forward target stored in state.json: ${problem}`,
    );
    return null;
  }
  return { url: stored, source: "settings" };
}

/**
 * Returns the URL PayPal Emulator forwards received PayPal webhooks to, or "" when
 * none is set. Optional: with no target, PayPal Emulator still receives and logs
 * events but doesn't forward them.
 * Example: http://localhost:3000/api/webhooks/paypal (your app on the default port)
 */
export function getForwardUrl(): string {
  return forwardUrlSetting()?.url ?? "";
}

/** Returns whether a forward target is configured. */
export function hasForwardUrl(): boolean {
  return forwardUrlSetting() !== null;
}

/**
 * The target saved in Settings that PAYPAL_EMULATOR_FORWARD_URL is outranking, or
 * null. The locked Settings field names it, because it takes over deliveries
 * again the moment the variable is unset, and nothing else would say so.
 */
export function shadowedForwardUrl(): string | null {
  if (!process.env.PAYPAL_EMULATOR_FORWARD_URL) return null;
  const stored = storedForwardUrlSync();
  return stored && forwardTargetProblem(stored) === null ? stored : null;
}

/**
 * Whether the development-only forward bypass is on.
 *
 * By default PayPal Emulator does NOT relay a delivery it could not authenticate (see
 * lib/webhook-policy.ts). PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true lifts that for local
 * development — so you can drive your handler's own rejection path with a
 * payload PayPal Emulator has already judged forged. An environment variable, never a
 * UI toggle: only whoever starts the process can grant it, and PayPal Emulator itself
 * only ever binds loopback.
 */
export function getUnverifiedForwardOverride(): boolean {
  return resolveUnverifiedForwardOverride(
    process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED,
  );
}

/**
 * Whether `url` is PayPal Emulator's own approval page: the origin and path
 * {@link getApprovalReturnUrls} hands out, whatever query follows, so the
 * cancel leg's `?cancelled=1` matches too. The approval card reads it so the
 * dashboard overlay can settle in place instead of hard-navigating to the
 * page it already shows (#1022). Exact by construction: the same function
 * that built the URL decides, however the developer typed the host.
 */
export function isPayPalEmulatorApprovalPage(url: string | undefined): boolean {
  if (!url) return false;
  const page = new URL(getApprovalReturnUrls().returnUrl);
  try {
    const target = new URL(url);
    return target.origin === page.origin && target.pathname === page.pathname;
  } catch {
    // A stored URL that does not parse is not this page.
    return false;
  }
}
