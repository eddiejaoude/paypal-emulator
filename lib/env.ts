import "server-only";

import { resolveDbEnv } from "@/lib/state-store";
import { rawEnvironment } from "@/lib/env-flags";
import { maskClientId } from "@/lib/credential-profiles";
export { forcedOfflineByEnv, hasCredentials } from "@/lib/env-flags";
import { isLocalOrigin } from "@/lib/request-origin";
import { resolveUnverifiedForwardOverride } from "@/lib/webhook-policy";

/**
 * The port Studio runs on in dev — the one place it is written down. The
 * emulator URLs below and the tunnel's local target (lib/tunnel.ts) both
 * derive from it.
 */
export const DEFAULT_PORT = "2999";

/**
 * Studio's two operating modes:
 *   offline — no credentials. Studio serves a local PayPal API emulator backed
 *             by seeded sample data, so the developer can build with no account.
 *   sandbox — real credentials against PayPal's sandbox.
 *
 * There is no third mode: Studio never targets live PayPal, and a process
 * that asks for it is refused at boot (lib/env-flags.ts assertNoLiveIntent).
 */
export type StudioMode = "offline" | "sandbox";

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

/**
 * The literal PAYPAL_ENVIRONMENT value the process was started with, or null
 * when it is unset (or set to an empty string, which configures nothing).
 *
 * Display surfaces must report this rather than getMode(): the mode answers
 * "which database and API base is in use", so it reads "offline" for an
 * uncredentialed process whatever the variable says, and "sandbox" for an
 * unset variable and for a typo alike. Never use this for routing.
 */
export function getRawEnvironmentSetting(): string | null {
  return rawEnvironment();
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
  return "https://api-m.sandbox.paypal.com";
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
 *     Studio's unauthenticated UI, can never set it;
 *   • LOOPBACK ONLY — the value must resolve to this machine, so it cannot
 *     redirect Studio's credentialed calls to somebody else's host.
 */
export function getApiBaseOverride(): string | null {
  const raw = process.env.STUDIO_PAYPAL_API_BASE?.trim();
  if (!raw) return null;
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

/**
 * Returns a masked version of the `.env.local` client ID for display. The
 * masking itself lives in lib/credential-profiles.ts, so a profile's client
 * id and the environment's are shown the same way on the same card.
 */
export function getMaskedClientId(): string {
  return maskClientId(process.env.PAYPAL_CLIENT_ID ?? "");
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
 * Whether the development-only forward bypass is on.
 *
 * By default Studio does NOT relay a delivery it could not authenticate (see
 * lib/webhook-policy.ts). STUDIO_FORWARD_UNVERIFIED=true lifts that for local
 * development — so you can drive your handler's own rejection path with a
 * payload Studio has already judged forged. An environment variable, never a
 * UI toggle: only whoever starts the process can grant it, and Studio itself
 * only ever binds loopback.
 */
export function getUnverifiedForwardOverride(): boolean {
  return resolveUnverifiedForwardOverride(
    process.env.STUDIO_FORWARD_UNVERIFIED,
  );
}
