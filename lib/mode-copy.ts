/**
 * The words Studio uses for its two API targets, and for the controls that
 * move between them.
 *
 * Client-safe on purpose — no `server-only` fence, nothing read from
 * `process.env` — because the sentences are shared by the sidebar toggle, the
 * header chips, the dashboard's data-source strip and the Server Actions that
 * refuse a switch. Same reason `ADD_SANDBOX_HINT` lives in
 * lib/setup-credentials.ts: a label that is written down in six places is a
 * label six surfaces get to disagree about, and they did.
 *
 * The IDENTIFIERS are untouched. `offline` / `sandbox` are still the mode
 * strings, `mock` / `real` are still the persisted data source, and nothing
 * here renames a database file, an API field or a state key. This module is
 * the presentation layer for those values and nothing else.
 *
 * What the two words have to carry, because the old pair did not:
 *
 *   • "Offline" said what Studio is NOT doing, which left the emulator — the
 *     thing actually answering every call — unnamed on screen. It also read
 *     as "disconnected", so a developer who had just saved a verified sandbox
 *     app could not tell why the dashboard still showed samples.
 *   • "Sandbox" is ALSO the word for a stored credential profile ("add a
 *     sandbox with + in the header"), so the sidebar badge and the header
 *     chip appeared to be two views of one control. They are not: the mode
 *     decides WHERE a request goes, the profile decides WHO it authenticates
 *     as, and choosing a profile has never changed the mode.
 */

/**
 * Studio's two operating modes, as an identifier. Defined in this
 * client-safe leaf and re-exported by lib/env.ts (which is `server-only`, so
 * a Client Component cannot reach it) — one definition, both sides.
 *
 *   offline — every PayPal call is answered by Studio's built-in emulator.
 *   sandbox — calls go to PayPal's sandbox as the active credential profile.
 *
 * There is no third mode: Studio never targets live PayPal, and a process
 * that asks for it is refused at boot (lib/env-flags.ts assertNoLiveIntent).
 */
export type StudioMode = "offline" | "sandbox";

/** The mode, as the developer reads it. */
export const MODE_LABEL: Record<StudioMode, string> = {
  offline: "Local emulator",
  sandbox: "PayPal sandbox",
};

/**
 * What the sidebar control IS — the question it answers, not the value it
 * shows. "Environment" was the old heading, and it is the one word that could
 * equally have described the credential chip in the header.
 */
export const MODE_CONTROL_LABEL = "API target";

/** Where that control lives, for a sentence that has to send someone to it. */
export const MODE_CONTROL_LOCATION = `the ${MODE_CONTROL_LABEL} control in the sidebar`;

/** What the header's credential control IS, as its own visible label. */
export const SANDBOX_APP_LABEL = "Sandbox app";

/**
 * The sync menu's offline action, which both LEAVES the emulator and syncs.
 * It replaced "Sync real data", whose promise ("real data") named the outcome
 * and hid the mode change that makes it possible.
 */
export const SWITCH_AND_SYNC_ACTION = "Switch to PayPal sandbox & sync";

/** The sync menu's action while Studio is already on the sandbox. */
export const SYNC_SANDBOX_ACTION = "Sync sandbox data";

/** The sync menu's action when there is nothing but the emulator to refresh. */
export const RELOAD_SAMPLES_ACTION = "Reload samples";

/**
 * The pin, explained with the thing that has to change. One sentence, shared
 * by the sidebar's locked control, the header's sandbox menu, the sync menu
 * and `switchToSandbox`'s refusal — four surfaces that used to phrase it four
 * ways, one of which ("Offline is pinned") never said how to leave.
 */
export const OFFLINE_PIN_HINT =
  "STUDIO_OFFLINE=1 pins the local emulator. Remove it from your environment " +
  "and restart Studio to reach PayPal's sandbox.";

/**
 * What a stored profile is FOR while the emulator is answering. Said on the
 * chip, in the menu and in the sidebar's Settings tooltip, because the one
 * thing every one of them used to imply — that Studio is authenticating as
 * this app right now — is the thing that is not true.
 */
export const PROFILE_IDLE_HINT =
  "Studio is using the local emulator, so this app is not in use. Your " +
  "choice is saved for PayPal sandbox mode.";

/**
 * What a tick on a profile means, and — the half that was missing — what it
 * does not. A verified pair is a RECORD of a past exchange, not a live
 * connection: Studio holds no session with PayPal between calls.
 */
export const VERIFIED_MEANING =
  "PayPal accepted these credentials when they were last tested. It is a " +
  "record of that test, not a live connection.";
