/**
 * Everything Studio and PayPal can say about WHICH sandbox app a stored
 * profile is: the masked client id and the `app_id` PayPal reported, whether a
 * token exchange has ever succeeded with the pair and when, the sandbox
 * account it belongs to, and the developer's own note.
 *
 * One definition, three surfaces. "Which app am I authenticated as" is the
 * question that sends people to the Settings card, the one the header switcher
 * exists to answer, and the one the rail's `sandbox ✓` badge answers in
 * passing. All three read the tables below — the rail once did not, and a
 * profile PayPal had refused wore a red ✗ in the header and an amber "never
 * verified" one rail away, at the same instant.
 *
 * No hooks and no state: it is read by Client Components, so it inherits
 * their boundary rather than declaring one of its own.
 */

import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { fmtDateTimeFull } from "@/lib/format";
import { VERIFIED_MEANING } from "@/lib/mode-copy";

/** How much Studio actually knows about a profile's credentials working. */
export type ProfileVerification = "verified" | "failed" | "never";

/**
 * "Verified" means PayPal handed Studio a token for this exact pair AT SOME
 * POINT — it is a record of a past exchange, not a live connection. Studio
 * holds no session with PayPal between calls, and the tick is shown
 * identically while the local emulator is answering every request, so every
 * surface that renders it says which of the two it means (VERIFIED_MEANING in
 * lib/mode-copy.ts). The other two states are deliberately NOT one state:
 *
 *   • `never` — nothing has been exchanged. Every UI path proves a pair
 *     against PayPal before storing it, so this is a profile written into
 *     state.json outside the add flow: unproven rather than broken.
 *   • `failed` — PayPal was asked and REFUSED. That profile cannot serve a
 *     single call.
 *
 * Collapsing them makes an unproven profile look like a failure, and in a
 * switcher the collapse bites the other way round too: a refused profile
 * would sit in the list looking exactly as usable as a working one. Phase 2
 * split them here and on the Settings card; phase 4 finished the job by
 * pointing the rail's badge at this function instead of at `lastTestOk`
 * alone.
 */
export function profileVerification(
  profile: CredentialProfileSummary | null | undefined,
): ProfileVerification | "none" {
  // No profile at all is not a fourth kind of doubt: nothing is stored, so
  // there is nothing to have verified. The badge and the chip both need a row
  // for it, which is why it lives in the same union rather than each caller
  // inventing its own null branch — that is how the sidebar ended up with a
  // three-state enum that had no room for `failed`.
  if (!profile) return "none";
  if (!profile.lastTestedAt) return "never";
  return profile.lastTestOk ? "verified" : "failed";
}

/** Green only for proven; red for refused; amber for unproven; zinc for none. */
export const VERIFICATION_TONE: Record<ProfileVerification | "none", string> = {
  verified: "text-green-400",
  failed: "text-red-400",
  never: "text-amber-400",
  none: "text-zinc-400",
};

/**
 * Chip/badge presentation per state. The ONE table; the header chip, the
 * sidebar badge and the menu rows all read it.
 *
 * It exists because the three of them disagreed. The header derived its glyph
 * from `profileVerification`, while `app/dashboard/layout.tsx` derived the
 * rail's badge from `lastTestOk` alone and the sidebar only knew
 * `verified | unverified | none` — so a profile PayPal had refused at a
 * recorded timestamp showed a red ✗ in the header and an amber `sandbox ?`
 * one rail away, under a tooltip telling the developer to run the test that
 * had already run and failed. A shared component was not enough on its own:
 * the glyph, the word and the colour have to come from here too, or a surface
 * that renders none of this component still gets to have an opinion.
 *
 * `chipClass` and `badgeClass` carry their hover state so a caller composes
 * geometry only. Only `failed` is tinted: a header row of green chips would
 * shout on the state that needs no attention and leave the broken one looking
 * ordinary. The red is the house "this thing is broken" treatment, the same
 * triple the unreachable forward target wears (forward-target-chip.tsx:100).
 */
export const VERIFICATION_PRESENTATION: Record<
  ProfileVerification | "none",
  {
    /** The single mark a chip can afford. Empty when there is nothing to mark. */
    glyph: string;
    /** The same answer in words, for a tooltip or an accessible name. */
    word: string;
    /** Border/background for the header chip face, hover included. */
    chipClass: string;
    /** The rail badge's full text, glyph included. */
    badgeLabel: string;
    /** Border/background/text for the rail badge. */
    badgeClass: string;
    /**
     * The Settings status card's one-word value. In the table because the card
     * derived it locally for a release and got it wrong: `lastTestOk` alone
     * gave "Failed" the amber of "Never", so a profile PayPal had refused read
     * red in the chip, red on the rail and amber on the card at the same
     * instant. Its own vocabulary, not `word` — the card answers the heading
     * "Verified", so it says "Yes", not "verified with PayPal".
     */
    cardLabel: string;
  }
> = {
  verified: {
    glyph: "✓",
    // "credentials verified", not "verified": the shorter word made the tick
    // a claim about Studio's CONNECTION, which it has never been.
    word: "credentials verified with PayPal",
    chipClass: "border-zinc-800 bg-zinc-900 hover:border-zinc-700",
    badgeLabel: "sandbox ✓",
    badgeClass: "border-green-900 bg-green-950 text-green-400",
    cardLabel: "Yes",
  },
  failed: {
    glyph: "✗",
    word: "credentials refused by PayPal",
    chipClass: "border-red-800 bg-red-950/40 text-red-400 hover:bg-red-950/60",
    badgeLabel: "sandbox ✗",
    badgeClass: "border-red-800 bg-red-950/40 text-red-400",
    cardLabel: "Failed",
  },
  never: {
    glyph: "?",
    word: "credentials not verified yet",
    chipClass: "border-zinc-800 bg-zinc-900 hover:border-zinc-700",
    badgeLabel: "sandbox ?",
    badgeClass: "border-amber-900 bg-amber-950 text-amber-400",
    cardLabel: "Never",
  },
  none: {
    // No glyph rather than a fourth one: the chip drops the mark entirely
    // instead of inventing a symbol for "nothing is stored".
    glyph: "",
    word: "no sandbox app stored",
    chipClass: "border-zinc-800 bg-zinc-900 hover:border-zinc-700",
    badgeLabel: "no sandbox",
    badgeClass: "border-zinc-700 bg-zinc-800 text-zinc-400",
    cardLabel: "No sandbox",
  },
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
      {/* Every `truncate` here carries a `title`, the way the Simulate menu
          does (subscriber-actions.tsx:188). Without it a 52-character sandbox
          account email was cut in the 320px menu row AND in the Settings card,
          so the value could not be read anywhere in the product — the field
          existed to answer "which app is this" and answered half of it. */}
      <p
        className="mt-0.5 truncate font-mono text-xs text-zinc-400"
        title={profile.maskedClientId}
      >
        {profile.maskedClientId}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]">
        <dt className="text-zinc-400">App ID</dt>
        <dd
          className="truncate font-mono text-zinc-300"
          title={profile.appId ?? undefined}
        >
          {profile.appId ?? "not reported"}
        </dd>
        {/* The row answers "did PayPal accept this pair when it was last
            tested", and the heading now says so: a bare "Verified: yes" beside
            a green tick was read as "connected", which is a claim Studio
            cannot make — it mints a token per call and keeps no session. */}
        <dt className="text-zinc-400" title={VERIFIED_MEANING}>
          Credentials verified
        </dt>
        <dd
          className={VERIFICATION_TONE[verification]}
          title={VERIFIED_MEANING}
        >
          {verificationText(profile)}
        </dd>
        {profile.accountEmail && (
          <>
            <dt className="text-zinc-400">Account</dt>
            <dd className="truncate text-zinc-300" title={profile.accountEmail}>
              {profile.accountEmail}
            </dd>
          </>
        )}
        {profile.notes && (
          <>
            <dt className="text-zinc-400">Notes</dt>
            {/* Two lines, then the title. A note is free text, and an
                uncapped one made a menu row 205px against a 102px neighbour —
                twice the height for the field that identifies the app least,
                on a panel that has to fit several rows above the fold. */}
            <dd className="line-clamp-2 text-zinc-300" title={profile.notes}>
              {profile.notes}
            </dd>
          </>
        )}
      </dl>
    </>
  );
}
