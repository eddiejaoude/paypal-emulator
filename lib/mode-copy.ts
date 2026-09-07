/**
 * The words Studio uses for its two API targets, and for the controls that
 * move between them. ONE definition each, because the sidebar, the header
 * chips, the data-source strip, the Server Actions that refuse a switch and
 * the docs all render the same sentences.
 *
 * Client-safe on purpose — no `server-only` fence, nothing from
 * `process.env` — so a Client Component and a Server Action share them.
 *
 * The IDENTIFIERS are untouched: `offline` / `sandbox` are still the mode
 * strings, `mock` / `real` the persisted data source. This module is the
 * presentation layer for those values and nothing else.
 */

/**
 * Studio's two operating modes. Defined here rather than in lib/env.ts, which
 * is `server-only` and so cannot be the shared home; env.ts re-exports it.
 *
 *   offline — every PayPal call is answered by Studio's built-in emulator.
 *   sandbox — calls go to PayPal's sandbox as the active credential profile.
 *
 * There is no third mode: live intent is refused at boot (lib/env-flags.ts).
 */
export type StudioMode = "offline" | "sandbox";

/** The mode, as the developer reads it. */
export const MODE_LABEL: Record<StudioMode, string> = {
  offline: "Local emulator",
  sandbox: "PayPal sandbox",
};

/** What the sidebar control IS — the question it answers, not its value. */
export const MODE_CONTROL_LABEL = "API target";

/** Where that control lives, for a sentence that has to send someone to it. */
export const MODE_CONTROL_LOCATION = `the ${MODE_CONTROL_LABEL} control in the sidebar`;

/** What the header's credential control IS, as its own visible label. */
export const SANDBOX_APP_LABEL = "Sandbox app";

/** The sync menu's emulator action: it LEAVES the emulator and then syncs. */
export const SWITCH_AND_SYNC_ACTION = "Switch to PayPal sandbox & sync";

/** The sync menu's action while Studio is already on the sandbox. */
export const SYNC_SANDBOX_ACTION = "Sync sandbox data";

/** The sync menu's action when there is nothing but the emulator to refresh. */
export const RELOAD_SAMPLES_ACTION = "Reload samples";

/**
 * The pin, stated with the thing that has to change. Shared by the sidebar's
 * locked control, the sandbox menu, the sync menu, Settings, Health and
 * `switchToSandbox`'s refusal, so none of them can offer a click that the pin
 * would refuse.
 */
export const OFFLINE_PIN_HINT =
  "STUDIO_OFFLINE=1 pins the local emulator. Remove it from your environment " +
  "and restart Studio to reach PayPal's sandbox.";

/** What a stored profile is FOR while the emulator is answering. */
export const PROFILE_IDLE_HINT =
  "Studio is using the local emulator, so this app is not in use. Your " +
  "choice is saved for PayPal sandbox mode.";

/**
 * What a tick means, and what it does not: a RECORD of a past exchange, not a
 * live connection. Studio holds no session with PayPal between calls.
 */
export const VERIFIED_MEANING =
  "PayPal accepted these credentials when they were last tested. It is a " +
  "record of that test, not a live connection.";
