/**
 * Everything Studio and PayPal can say about WHICH sandbox app a stored
 * profile is: the masked client id and the `app_id` PayPal reported, whether a
 * token exchange has ever succeeded with the pair and when, the sandbox
 * account it belongs to, and the developer's own note.
 *
 * One definition, two surfaces. "Which app am I authenticated as" is the
 * question that sends people to the Settings card AND the one the header
 * switcher exists to answer, so both render this — a copy in the switcher is
 * how the two would have started disagreeing about what "verified" means,
 * which is the one field here a developer acts on.
 *
 * No hooks and no state: it is read by two Client Components, so it inherits
 * their boundary rather than declaring one of its own.
 */

import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { fmtDateTimeFull } from "@/lib/format";

/** How much Studio actually knows about a profile's credentials working. */
export type ProfileVerification = "verified" | "failed" | "never";

/**
 * "Verified" means PayPal handed Studio a token for this exact pair. The other
 * two are deliberately NOT one state:
 *
 *   • `never` — nothing has been exchanged. A profile imported from the old
 *     `.env.local` pair arrives this way, and it was a working pair, so it is
 *     unproven rather than broken.
 *   • `failed` — PayPal was asked and REFUSED. That profile cannot serve a
 *     single call.
 *
 * Collapsing them made a legacy import look like a failure (#274 phase 2 split
 * them in the sidebar badge for that reason), and in a switcher the collapse
 * bites the other way round too: a refused profile would sit in the list
 * looking exactly as usable as a working one.
 */
export function profileVerification(
  profile: CredentialProfileSummary,
): ProfileVerification {
  if (!profile.lastTestedAt) return "never";
  return profile.lastTestOk ? "verified" : "failed";
}

/** Green only for proven; red for refused; amber for unproven. */
export const VERIFICATION_TONE: Record<ProfileVerification, string> = {
  verified: "text-green-400",
  failed: "text-red-400",
  never: "text-amber-400",
};

/**
 * The single glyph the chip and the badge can afford, matching the sidebar's
 * `sandbox ✓` / `sandbox ?` vocabulary and adding the mark that vocabulary has
 * no room for.
 */
export const VERIFICATION_GLYPH: Record<ProfileVerification, string> = {
  verified: "✓",
  failed: "✗",
  never: "?",
};

/**
 * The same three states in words, for the accessible name of a control whose
 * visible answer is a coloured glyph. A screen reader gets the sentence; the
 * glyph is hidden from it.
 */
export const VERIFICATION_WORDS: Record<ProfileVerification, string> = {
  verified: "verified with PayPal",
  failed: "refused by PayPal",
  never: "not verified yet",
};

/** The verified line: what happened, and when it happened. */
export function verificationText(profile: CredentialProfileSummary): string {
  if (!profile.lastTestedAt) return "never";
  return `${profile.lastTestOk ? "yes" : "failed"}, ${fmtDateTimeFull(
    profile.lastTestedAt,
  )}`;
}

/**
 * The masked client id and the identity table. A fragment, so each call site
 * keeps ownership of the box it sits in — the Settings row is a card, the
 * switcher row is a menu entry.
 */
export function CredentialProfileIdentity({
  profile,
}: {
  profile: CredentialProfileSummary;
}) {
  const verification = profileVerification(profile);

  return (
    <>
      <p className="mt-0.5 truncate font-mono text-xs text-zinc-400">
        {profile.maskedClientId}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]">
        <dt className="text-zinc-400">App ID</dt>
        <dd className="truncate font-mono text-zinc-300">
          {profile.appId ?? "not reported"}
        </dd>
        <dt className="text-zinc-400">Verified</dt>
        <dd className={VERIFICATION_TONE[verification]}>
          {verificationText(profile)}
        </dd>
        {profile.accountEmail && (
          <>
            <dt className="text-zinc-400">Account</dt>
            <dd className="truncate text-zinc-300">{profile.accountEmail}</dd>
          </>
        )}
        {profile.notes && (
          <>
            <dt className="text-zinc-400">Notes</dt>
            <dd className="text-zinc-300">{profile.notes}</dd>
          </>
        )}
      </dl>
    </>
  );
}
