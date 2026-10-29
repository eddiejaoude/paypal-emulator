import "server-only";

import {
  latestDeveloperTokenExchange,
  type DeveloperTokenExchange,
} from "@/lib/api-log-store";
import { getMode } from "@/lib/env";
import { MODE_CONTROL_LABEL, type PayPalEmulatorMode } from "@/lib/mode-copy";
import { EMULATOR_CLIENT_ID } from "@/lib/setup-credentials";
import { getConfig, setConfig } from "@/lib/state-store";

/**
 * The credential/target mismatch hint (#1192). Moving an app from the
 * emulator to PayPal's sandbox takes two switches, the app's own pair in its
 * `.env` and PayPal Emulator's API target, and nothing else says when only
 * one of them moved:
 *
 *   emulator + a PayPal-shaped id   the emulator accepts any pair, so the
 *                                   app works and nothing reaches PayPal;
 *   sandbox + the emulator's pair   PayPal answers `invalid_client`.
 *
 * Read from the newest developer token exchange the proxy stamped
 * (latestDeveloperTokenExchange), and only when that exchange went to the
 * target PayPal Emulator is on NOW: after a switch the old mismatch is no
 * longer the developer's problem, and the next exchange on the new target
 * decides. A cassette row never matches a target, and `other` is never a
 * mismatch, so neither shows anything.
 */

/**
 * The state.json key holding the dismissed exchange's row id. One id, not a
 * flag: a later mismatching exchange is a different row and shows the hint
 * again. Stored the way lib/first-session.ts stores its dismissal.
 */
const DISMISSED_KEY = "credential_hint_dismissed_id";

/** What a hint says about one exchange, and which row it is about. */
export interface CredentialHint {
  /** The api_logs row the hint is about: what Dismiss stores. */
  exchangeId: string;
  message: string;
}

/** The api_logs `target` a mode's calls are recorded under. */
const TARGET_OF_MODE: Record<PayPalEmulatorMode, string> = {
  offline: "emulator",
  sandbox: "sandbox",
};

/**
 * The hint for one exchange on the current mode, or null when there is no
 * mismatch to report. Pure, so every boundary is a table row in a test.
 */
export function credentialHintFor(
  exchange: DeveloperTokenExchange | null,
  mode: PayPalEmulatorMode,
  dismissedId: string,
): CredentialHint | null {
  if (!exchange || exchange.id === dismissedId) return null;
  if (exchange.target !== TARGET_OF_MODE[mode]) return null;
  if (mode === "offline" && exchange.credentialKind === "paypal-shaped") {
    return {
      exchangeId: exchange.id,
      message:
        "Your app's last token request sent a PayPal sandbox client id to " +
        "the local emulator. The emulator accepts any pair, so it worked, " +
        "but nothing reached PayPal. To use PayPal's sandbox, switch the " +
        `${MODE_CONTROL_LABEL} in the sidebar.`,
    };
  }
  if (mode === "sandbox" && exchange.credentialKind === "emulator-pair") {
    return {
      exchangeId: exchange.id,
      message:
        `Your app's last token request sent the emulator's ${EMULATOR_CLIENT_ID} ` +
        "client id to PayPal's sandbox, which refuses it. Put your sandbox " +
        "app's client id and secret in your app's .env and restart it.",
    };
  }
  return null;
}

/** The hint for this render, or null. Three reads, no PayPal call. */
export async function credentialHintForRender(): Promise<CredentialHint | null> {
  const [exchange, mode, dismissedId] = await Promise.all([
    latestDeveloperTokenExchange(),
    getMode(),
    getConfig(DISMISSED_KEY, ""),
  ]);
  return credentialHintFor(exchange, mode, dismissedId);
}

/** Hide the hint for this exchange; a newer mismatching one shows again. */
export async function dismissCredentialHint(exchangeId: string): Promise<void> {
  await setConfig(DISMISSED_KEY, exchangeId);
}
