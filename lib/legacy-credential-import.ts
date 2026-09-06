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
 * Runs exactly once ever, guarded by a state flag rather than by "are there
 * profiles?". Re-importing on every boot would resurrect a profile the
 * developer deleted on purpose, and re-importing whenever the list happened to
 * be empty would do the same thing more confusingly.
 */

import { adoptLegacySandboxDb } from "@/lib/db";
import { addCredentialProfile } from "@/lib/credential-profiles";
import { ACTIVE_PROFILE_KEY, getConfig, setConfig } from "@/lib/state-store";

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

    // The single-sandbox `sandbox.db` this Studio replaced holds what the OLD
    // Studio synced with exactly these credentials, so it belongs to the
    // profile just created and to no other. Renaming it is what keeps that
    // data reachable: per-profile files are named `sandbox.<profileId>.db`,
    // and an unnamed one is invisible to every enumeration in lib/db — a file
    // full of subscribers PayPal can never hand back, sitting where nothing
    // reads it.
    const adoption = adoptLegacySandboxDb(outcome.id);
    console.log(
      `[studio] imported the PAYPAL_CLIENT_ID from .env.local as the profile "${LEGACY_IMPORT_PROFILE_LABEL}". ` +
        "Studio no longer reads those variables, so you can delete both lines." +
        (adoption === "adopted"
          ? ` Your existing sandbox.db is now that profile's database file, sandbox.${outcome.id}.db.`
          : ""),
    );
    if (adoption === "target-exists") {
      // Refused rather than overwritten, and said out loud: the file still
      // holds the old Studio's synced data, and nothing left in this one can
      // open a database called sandbox.db.
      console.warn(
        `[studio] left sandbox.db in place: sandbox.${outcome.id}.db already exists. ` +
          "Move or delete sandbox.db by hand once you no longer need it.",
      );
    }
  } catch (err) {
    console.error(
      `[studio] could not import the .env.local credentials: ${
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
