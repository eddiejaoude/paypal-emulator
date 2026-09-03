import "server-only";

import type { PayPalEnvironment } from "@/types";
import { resolveDbEnv } from "@/lib/state-store";
import { isLocalOrigin } from "@/lib/request-origin";
import {
  resolveUnverifiedForwardOverride,
  type UnverifiedForwardOverride,
} from "@/lib/webhook-policy";

/**
 * The port Studio runs on in dev — the one place it is written down. The
 * emulator URLs below and the tunnel's local target (lib/tunnel.ts) both
 * derive from it.
 */
export const DEFAULT_PORT = "2999";

/**
 * Studio's three operating modes:
 *   offline — no credentials. Studio serves a local PayPal API emulator backed
 *             by seeded sample data, so the developer can build with no account.
 *   sandbox — real credentials against PayPal's sandbox.
 *   live    — real credentials against production.
 */
export type StudioMode = "offline" | "sandbox" | "live";

/**
 * Checks if the required PayPal credentials are present in env.
 * Only call this in Server Components or Server Actions.
 */
export function hasCredentials(): boolean {
  return !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}

/**
 * Offline is forced by the environment when there are no credentials, or when
 * PAYPAL_ENVIRONMENT=offline is set explicitly. This check is synchronous and
 * does not consult the database.
 */
export function forcedOfflineByEnv(): boolean {
  return process.env.PAYPAL_ENVIRONMENT === "offline" || !hasCredentials();
}

/**
 * True when Studio should run fully offline against the built-in emulator.
 *
 * Offline when the environment forces it (no credentials), OR when the persisted
 * data source is "mock" — so loading sample data behaves exactly like having no
 * credentials, even when real keys are present. Async to preserve the previous
 * (DB-backed) signature; the resolution itself is a synchronous state read.
 */
export async function isOffline(): Promise<boolean> {
  return resolveDbEnv() === "offline";
}

/** Resolve the current operating mode. Also names the active database file. */
export async function getMode(): Promise<StudioMode> {
  return resolveDbEnv();
}

/** Returns the configured environment (defaults to sandbox for safety). */
export function getEnvironment(): PayPalEnvironment {
  const env = process.env.PAYPAL_ENVIRONMENT;
  return env === "live" ? "live" : "sandbox";
}

/**
 * The literal PAYPAL_ENVIRONMENT value the process was started with, or null
 * when it is unset (or set to an empty string, which configures nothing).
 *
 * Display surfaces must report this rather than getEnvironment(): that narrows
 * to the two values the PayPal API client can target, so it answers "sandbox"
 * for `offline`, for an unset variable, and for a typo alike. Never use this
 * for routing — use getEnvironment() / getMode().
 */
export function getRawEnvironmentSetting(): string | null {
  return process.env.PAYPAL_ENVIRONMENT || null;
}

/**
 * The configured emulator base URL, or null when none is set or the one that
 * is set is not loopback.
 *
 * Same fence, and for the same reason, as STUDIO_PAYPAL_API_BASE (see
 * `getApiBaseOverride` below): this value is where Studio's own PayPal client
 * points in offline mode, and it is also the URL the Connect wizard tells the
 * developer to configure in their app. A non-loopback value would redirect
 * both off this machine, so it is ignored with a warning and the loopback
 * default is used instead.
 */
function getMockUrlOverride(): string | null {
  const raw = process.env.STUDIO_MOCK_URL?.trim();
  if (!raw) return null;
  if (!isLocalOrigin(raw)) {
    warnOnce(
      "remote-mock-url",
      `[studio] Ignoring STUDIO_MOCK_URL=${raw}: only a loopback address is ` +
        "accepted, so Studio's emulator calls cannot be redirected off this " +
        "machine. Using the default instead.",
    );
    return null;
  }
  return raw;
}

/**
 * Base URL the local emulator is served from. Used internally by Studio's own
 * API client so it dogfoods the exact same endpoints the developer's SDK hits.
 * 127.0.0.1 (not localhost) avoids IPv6 resolution mismatches on self-calls.
 */
export function getMockBaseUrl(): string {
  return getMockUrlOverride() ?? `http://127.0.0.1:${DEFAULT_PORT}/api/mock`;
}

/** Human-friendly emulator URL shown in the Connect wizard and docs. */
export function getMockPublicUrl(): string {
  return getMockUrlOverride() ?? `http://localhost:${DEFAULT_PORT}/api/mock`;
}

/** Studio's buyer-approval interstitial (app/approve/page.tsx). */
const APPROVE_PATH = "/approve";

/**
 * Studio's own origin, as the developer reaches it. Taken from STUDIO_MOCK_URL
 * when one is set (it is loopback-fenced above and names the port Studio is
 * actually served on), otherwise the dev default.
 */
function getStudioOrigin(): string {
  const override = getMockUrlOverride();
  if (override) {
    try {
      return new URL(override).origin;
    } catch {
      // Not parseable — fall through to the default below.
    }
  }
  return `http://localhost:${DEFAULT_PORT}`;
}

/**
 * The application_context URLs Studio sends with a subscription create — where
 * PayPal returns the buyer after they approve or cancel.
 *
 * Studio's own /approve route, absolutely qualified: it is the surface that
 * already speaks about an approval (the emulator hands out the same path, and
 * reviseSubscriber links to it), so the return leg lands back in Studio
 * instead of on the public internet — the previous https://example.com/return
 * made that leg impossible to follow. PayPal appends its own query
 * (?subscription_id=…&token=…) on the way back; `cancelled=1` is what
 * distinguishes the two landings.
 */
export function getApprovalReturnUrls(): {
  returnUrl: string;
  cancelUrl: string;
} {
  const approve = `${getStudioOrigin()}${APPROVE_PATH}`;
  return { returnUrl: approve, cancelUrl: `${approve}?cancelled=1` };
}

/**
 * Returns the base API URL for the current mode. In offline mode this points at
 * Studio's own emulator so no network or PayPal account is required. Async
 * because offline detection consults the persisted data-source flag.
 */
export async function getApiBase(): Promise<string> {
  if (await isOffline()) return getMockBaseUrl();
  const override = getApiBaseOverride();
  if (override) return override;
  return getEnvironment() === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

/**
 * Deliberate test seam: point Studio's PayPal client at a local stand-in.
 *
 * Webhook signature verification is a security path, and the only way to
 * exercise its SUCCESS / FAILURE / no-answer branches end-to-end is to
 * control what PayPal replies. This exists for that, and is fenced so it can
 * never become a production bypass:
 *
 *   • environment variable only — a browser session, or anything that reaches
 *     Studio's unauthenticated UI, can never set it (same rule as
 *     STUDIO_ALLOW_LIVE);
 *   • LOOPBACK ONLY — the value must resolve to this machine, so it cannot
 *     redirect Studio's credentialed calls to somebody else's host;
 *   • inert in live mode — with PAYPAL_ENVIRONMENT=live it is ignored
 *     outright, so production traffic always goes to PayPal.
 */
export function getApiBaseOverride(): string | null {
  const raw = process.env.STUDIO_PAYPAL_API_BASE?.trim();
  if (!raw) return null;
  if (getEnvironment() === "live") {
    warnOnce(
      "live-api-base-override",
      "[studio] Ignoring STUDIO_PAYPAL_API_BASE: Studio is pointed at live " +
        "PayPal, where the API base is never overridden.",
    );
    return null;
  }
  if (!isLocalOrigin(raw)) {
    warnOnce(
      "remote-api-base-override",
      `[studio] Ignoring STUDIO_PAYPAL_API_BASE=${raw}: only a loopback ` +
        "address is accepted, so credentialed calls cannot be redirected off " +
        "this machine.",
    );
    return null;
  }
  warnOnce(
    "api-base-override",
    `[studio] STUDIO_PAYPAL_API_BASE=${raw} — PayPal API calls (including ` +
      "webhook signature verification) go to that local stand-in, not to " +
      "PayPal. For testing only.",
  );
  return raw.replace(/\/+$/, "");
}

/**
 * Log a given warning once per process, so a per-request check stays quiet.
 *
 * Exported for the same reason the env checks below use it: a fallback the
 * developer needs to know about (an ignored override, a catalog file that
 * wouldn't evaluate) must say so exactly once, not on every render.
 */
const warned = new Set<string>();
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/**
 * The live-write opt-in itself: STUDIO_ALLOW_LIVE=true, and nothing else.
 *
 * Exported so a surface that has to say whether writes are possible BEFORE
 * one is attempted — the Test Lab reads the same answer the gate below will
 * give — cannot invent a second reading of the variable. Server-only by
 * construction: this module never reaches the browser, so no client can
 * derive it (and a client-derived answer would be a suggestion, not a gate).
 */
export function liveWritesEnabled(): boolean {
  return process.env.STUDIO_ALLOW_LIVE === "true";
}

/**
 * Server-enforced opt-in for live-mode mutations.
 *
 * Reads are always allowed, but anything that would move real money or change
 * real PayPal account state (POST/PUT/PATCH/DELETE against api-m.paypal.com)
 * requires STUDIO_ALLOW_LIVE=true. Deliberately an environment variable, not
 * a UI toggle: only whoever operates the process can grant it, so a browser
 * session (or anything that reaches an unauthenticated Studio) can never
 * flip Studio into mutating production.
 */
export async function assertLiveMutationAllowed(method: string): Promise<void> {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return;
  if ((await getMode()) !== "live") return;
  if (liveWritesEnabled()) return;
  throw new Error(
    "Blocked a live-mode PayPal mutation. Studio is running with " +
      "PAYPAL_ENVIRONMENT=live, and write operations against the live API " +
      "are disabled unless STUDIO_ALLOW_LIVE=true is also set. Set it only " +
      "if you intend Studio to modify your production PayPal account.",
  );
}

/** Returns a masked version of the client ID for display. */
export function getMaskedClientId(): string {
  const id = process.env.PAYPAL_CLIENT_ID ?? "";
  if (id.length < 8) return "••••••••";
  return `${id.slice(0, 6)}••••••••${id.slice(-4)}`;
}

/** Returns whether the secret is set — never exposes any characters. */
export function hasSecret(): boolean {
  return !!process.env.PAYPAL_CLIENT_SECRET;
}

/** Returns a fully masked placeholder for the client secret display. */
export function getMaskedSecret(): string {
  const s = process.env.PAYPAL_CLIENT_SECRET ?? "";
  return s.length > 0 ? "••••••••••••••••••••••••" : "";
}

/** Returns the raw client ID (for non-sensitive contexts like setup confirmation). */
export function getClientId(): string {
  return process.env.PAYPAL_CLIENT_ID ?? "";
}

/**
 * Returns the URL Studio forwards received PayPal webhooks to.
 * Optional — if unset, Studio still receives and logs events but doesn't forward.
 * Example: http://localhost:3000/api/webhooks/paypal (your app on the default port)
 */
export function getForwardUrl(): string {
  return process.env.STUDIO_FORWARD_URL ?? "";
}

/** Returns whether a forward target is configured. */
export function hasForwardUrl(): boolean {
  return !!process.env.STUDIO_FORWARD_URL;
}

/**
 * Resolved state of the development-only forward bypass.
 *
 * By default Studio does NOT relay a delivery it could not authenticate (see
 * lib/webhook-policy.ts). STUDIO_FORWARD_UNVERIFIED=true lifts that for local
 * development — so you can drive your handler's own rejection path with a
 * payload Studio has already judged forged — and is refused outright in live
 * mode. Like STUDIO_ALLOW_LIVE it is an environment variable, never a UI
 * toggle: only whoever starts the process can grant it.
 */
export function getUnverifiedForwardOverride(): UnverifiedForwardOverride {
  return resolveUnverifiedForwardOverride({
    flag: process.env.STUDIO_FORWARD_UNVERIFIED,
    environment: getEnvironment(),
  });
}
