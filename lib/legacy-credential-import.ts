import "server-only";

/**
 * One-time adoption of the `.env.local` credential pair.
 *
 * Before Phase 2, PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET in the process env
 * WERE Studio's credentials. Nothing reads them any more, so a developer
 * upgrading in place would have started the server and been sent to the
 * first-run wizard to paste credentials the machine already had. That is the
 * upgrade experience this module exists to prevent: the pair becomes an
 * ordinary stored profile, active, on the first boot that sees it.
 *
 * NO token exchange. Every other route into a profile proves the pair against
 * PayPal's sandbox first (app/actions/credentials.ts), but this pair was
 * already the working credential — and making a network call a precondition
 * of booting would strand a developer whose PayPal is unreachable, offline, or
 * behind a proxy, with no UI yet rendered to explain why. `lastTestOk` stays
 * false and `appId` null: unproven, not proven-bad. The Settings card's
 * "Test credentials" button is the way to fill them in — it records its
 * outcome against the profile (`recordCredentialTest`), which is what makes
 * that sentence true rather than an instruction with no effect.
 *
 * It also adopts the database that pair had filled: a pre-per-profile
 * `sandbox.db` is renamed to the new profile's `sandbox.<profileId>.db`
 * (lib/db.ts), because those rows were synced with these very credentials
 * and nothing in this Studio can open a file by the old name.
 *
 * The import runs exactly once ever, guarded by a state flag rather than by
 * "are there profiles?". Re-importing on every boot would resurrect a profile
 * the developer deleted on purpose, and re-importing whenever the list
 * happened to be empty would do the same thing more confusingly.
 *
 * The ADOPTION is not once-only, and must not be: `adoptStrandedSandboxDb`
 * runs on every boot, because a `sandbox.db` can outlive the import that
 * should have taken it — there may never have been an env pair to import (a
 * machine that stored profiles before the per-profile layout), or the rename
 * may have failed while the import itself succeeded. A file nothing will ever
 * open again is either adopted or named in the log; it is never passed over
 * in silence.
 */

import { adoptLegacySandboxDb, legacySandboxDbPath } from "@/lib/db";
import { addCredentialProfile } from "@/lib/credential-profiles";
import {
  ACTIVE_PROFILE_KEY,
  getConfig,
  profileListAuthoritative,
  readCredentialProfiles,
  setConfig,
} from "@/lib/state-store";

/** How the imported profile is labelled. Quoted by the Settings notice. */
export const LEGACY_IMPORT_PROFILE_LABEL = "Imported from .env.local";

/** Set once the import has run, successfully or with nothing to import. */
const IMPORT_DONE_KEY = "legacy_env_import_done";

/**
 * Set only when a profile was actually created, and cleared when the
 * developer dismisses the notice. Separate from the done flag because the
 * notice is a message about a thing that happened, and dismissing it must not
 * make the import eligible to run again.
 */
const IMPORT_NOTICE_KEY = "legacy_env_import_notice";

/**
 * Import the env pair as a profile, if there is one and it has never been
 * imported.
 *
 * Called from the root `instrumentation.ts`, so it must not throw: a failure
 * here — an unwritable data dir, a hand-broken state.json — would take down a
 * process that is otherwise perfectly able to run offline. It logs instead.
 *
 * Safe to call concurrently. Two boots racing can both pass the flag check
 * and write, and the loser's write is simply the same profile again, under a
 * de-duplicated id (`profileId` in lib/credential-profiles.ts), which is
 * cosmetic rather than dangerous. The alternative — a lock file on the boot
 * path — costs more than the duplicate it would prevent.
 */
export async function importLegacyEnvCredentials(): Promise<void> {
  try {
    const clientId = process.env.PAYPAL_CLIENT_ID;
    const secret = process.env.PAYPAL_CLIENT_SECRET;
    if (!clientId || !secret) return;
    if ((await getConfig(IMPORT_DONE_KEY, "")) === "1") return;

    const outcome = await addCredentialProfile({
      label: LEGACY_IMPORT_PROFILE_LABEL,
      clientId,
      secret,
    });
    if ("error" in outcome) {
      console.error(
        `[studio] could not import the .env.local credentials: ${outcome.error}`,
      );
      return;
    }
    // Order matters: the flag goes down only once the profile is on disk, so a
    // crash between the two retries the import rather than losing the pair.
    await setConfig(ACTIVE_PROFILE_KEY, outcome.id);
    await setConfig(IMPORT_DONE_KEY, "1");
    await setConfig(IMPORT_NOTICE_KEY, "1");

    console.log(
      `[studio] imported the PAYPAL_CLIENT_ID from .env.local as the profile "${LEGACY_IMPORT_PROFILE_LABEL}". ` +
        "Studio no longer reads those variables, so you can delete both lines.",
    );
    adoptForImportedProfile(outcome.id);
  } catch (err) {
    console.error(
      `[studio] could not import the .env.local credentials: ${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}

/**
 * Give the just-imported profile the `sandbox.db` those credentials filled.
 *
 * The single-sandbox `sandbox.db` this Studio replaced holds what the OLD
 * Studio synced with exactly these credentials, so it belongs to the profile
 * just created and to no other. Renaming it is what keeps that data
 * reachable: per-profile files are named `sandbox.<profileId>.db`, and an
 * unnamed one is invisible to every enumeration in lib/db — a file full of
 * subscribers PayPal can never hand back, sitting where nothing reads it.
 *
 * Its OWN try/catch, and that is the point of the function. The rename ran
 * inside the import's, after the one-shot flag was already written, so a
 * failure — EPERM, a file another process still holds, a data dir on another
 * device — was reported as "could not import the .env.local credentials",
 * which was false: the profile was imported and is on disk. The sentence now
 * names both files, and nothing about the credential import is retried or
 * reported because a rename failed.
 *
 * A failure is not final either. The profile exists, so the next boot's
 * `adoptStrandedSandboxDb` finds the same `sandbox.db` beside exactly one
 * stored profile and tries again.
 */
function adoptForImportedProfile(profileId: string): void {
  const legacy = legacySandboxDbPath();
  if (!legacy) return;
  const target = `sandbox.${profileId}.db`;
  try {
    if (adoptLegacySandboxDb(profileId) === "adopted") {
      console.log(
        `[studio] Your existing sandbox.db is now that profile's database ` +
          `file, ${target}.`,
      );
      return;
    }
    // Refused rather than overwritten, and said out loud: the file still
    // holds the old Studio's synced data, and nothing left in this one can
    // open a database called sandbox.db.
    console.warn(
      `[studio] left ${legacy} in place: ${target} already exists. ` +
        "Move or delete sandbox.db by hand once you no longer need it.",
    );
  } catch (err) {
    console.error(
      `[studio] imported the .env.local credentials, but could not rename ` +
        `${legacy} to ${target}: ${err instanceof Error ? err.message : err}. ` +
        "The profile is saved; its old data is still in sandbox.db and " +
        "Studio will try the rename again on the next start.",
    );
  }
}

/**
 * Adopt a `sandbox.db` that has no `.env.local` pair to arrive with.
 *
 * Stored profiles existed before the per-profile layout, so a machine can
 * hold profiles in state.json, no env pair to import, and a full
 * `sandbox.db`. Nothing adopted it: the import above never ran, the
 * enumerations in lib/db exclude that name by design, and the orphan sweep
 * does not know it. The active profile simply rendered empty and offered
 * "Switch & sync" over a file full of subscribers no PayPal API can hand
 * back, and not one line of log mentioned it.
 *
 * With exactly ONE stored profile the owner is not a guess — there is nothing
 * else the file could belong to — so it is adopted. With none, or with
 * several, Studio cannot know which account synced it and says so instead:
 * naming a file it will not touch is the only honest answer, and a warning on
 * every boot is the recoverable outcome. Same for a profile that already has
 * its own file: overwriting newer data to recover older is not a trade Studio
 * may make on its own.
 *
 * Called from instrumentation.ts, so it must not throw for the same reason
 * the import must not: a process that can otherwise run offline has to boot.
 */
export async function adoptStrandedSandboxDb(): Promise<void> {
  try {
    const legacy = legacySandboxDbPath();
    if (!legacy) return;

    const profiles = profileListAuthoritative() ? readCredentialProfiles() : [];
    const only = profiles.length === 1 ? profiles[0] : undefined;
    if (only && adoptLegacySandboxDb(only.id) === "adopted") {
      console.log(
        `[studio] Adopted the pre-per-profile sandbox.db as sandbox.${only.id}.db, ` +
          `the database file of your only sandbox profile "${only.label}". ` +
          "Nothing in this Studio opens a file called sandbox.db, so its " +
          "synced data and subscribers were unreachable.",
      );
      return;
    }

    const ids = profiles.map((p) => p.id).join(", ");
    console.warn(
      `[studio] ${legacy} is left over from a Studio that kept one shared ` +
        "sandbox database, and nothing reads that name any more: each profile " +
        "now has its own sandbox.<profileId>.db. Rename it to the profile it " +
        "belongs to to keep its data, or delete it." +
        (ids ? ` Stored profile ids: ${ids}.` : ""),
    );
  } catch (err) {
    console.error(
      `[studio] could not check for a leftover sandbox.db: ${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}

/**
 * Whether Settings should still be showing the "delete those two lines"
 * notice. Read from the Settings Server Component and passed down.
 */
export async function legacyImportNoticePending(): Promise<boolean> {
  return (await getConfig(IMPORT_NOTICE_KEY, "")) === "1";
}

/** Stop showing the notice. The import stays done. */
export async function dismissLegacyImportNotice(): Promise<void> {
  await setConfig(IMPORT_NOTICE_KEY, "");
}
