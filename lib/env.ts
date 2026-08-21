import "server-only";

import type { PayPalEnvironment } from "@/types";
import { getDataSource } from "@/lib/sync-store";

/** Where Studio runs in dev — used to build the local emulator URL. */
const DEFAULT_PORT = "2999";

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
 * credentials, even when real keys are present. Async because it reads the
 * persisted data-source flag.
 */
export async function isOffline(): Promise<boolean> {
  if (forcedOfflineByEnv()) return true;
  return (await getDataSource()) === "mock";
}

/** Resolve the current operating mode. */
export async function getMode(): Promise<StudioMode> {
  if (await isOffline()) return "offline";
  return process.env.PAYPAL_ENVIRONMENT === "live" ? "live" : "sandbox";
}

/** Returns the configured environment (defaults to sandbox for safety). */
export function getEnvironment(): PayPalEnvironment {
  const env = process.env.PAYPAL_ENVIRONMENT;
  return env === "live" ? "live" : "sandbox";
}

/**
 * Base URL the local emulator is served from. Used internally by Studio's own
 * API client so it dogfoods the exact same endpoints the developer's SDK hits.
 * 127.0.0.1 (not localhost) avoids IPv6 resolution mismatches on self-calls.
 */
export function getMockBaseUrl(): string {
  return (
    process.env.STUDIO_MOCK_URL ?? `http://127.0.0.1:${DEFAULT_PORT}/api/mock`
  );
}

/** Human-friendly emulator URL shown in the Connect wizard and docs. */
export function getMockPublicUrl(): string {
  return (
    process.env.STUDIO_MOCK_URL ?? `http://localhost:${DEFAULT_PORT}/api/mock`
  );
}

/**
 * Returns the base API URL for the current mode. In offline mode this points at
 * Studio's own emulator so no network or PayPal account is required. Async
 * because offline detection consults the persisted data-source flag.
 */
export async function getApiBase(): Promise<string> {
  if (await isOffline()) return getMockBaseUrl();
  return getEnvironment() === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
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
  if (process.env.STUDIO_ALLOW_LIVE === "true") return;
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
