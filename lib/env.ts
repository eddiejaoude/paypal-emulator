import type { PayPalEnvironment } from "@/types";

/**
 * Checks if the required PayPal credentials are present in env.
 * Only call this in Server Components or Server Actions.
 */
export function hasCredentials(): boolean {
  return !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}

/** Returns the configured environment (defaults to sandbox for safety). */
export function getEnvironment(): PayPalEnvironment {
  const env = process.env.PAYPAL_ENVIRONMENT;
  return env === "live" ? "live" : "sandbox";
}

/** Returns the base API URL for the current environment. */
export function getApiBase(): string {
  return getEnvironment() === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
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
