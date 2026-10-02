/**
 * The Voice rule's "US English everywhere", as the one word list both of its
 * checks read: the DOM check over the dispute row
 * (tests/component/dispute-actions-copy.test.tsx, #562) and the source scan
 * over every string and docs page (tests/unit/copy-spelling.test.ts, #689).
 * One list, so the two cannot drift into two conventions.
 *
 * The spelling classes, as the pairs that reach Studio's copy: `-our` for
 * `-or`, `-ise`/`-isation` for `-ize`/`-ization`, `-ce` for `-se`, `-ogue`
 * for `-og`, `grey` for `gray`, and the single `-l` forms. A word list rather
 * than a pattern, because `/\w+our\b/` also matches "your", "four" and "hour".
 *
 * Two `cancel` forms are deliberately absent. `cancelled` is a US spelling
 * (Merriam-Webster lists it beside `canceled`), and PayPal's own values spell
 * it that way (`BILLING.SUBSCRIPTION.CANCELLED`, the subscription, invoice and
 * tracker status `CANCELLED`), so copy that names those states matches the API
 * it mirrors. `cancellation` is the only spelling in US English. `cancelling`
 * has no PayPal value behind it, so it is banned, and so are `labelled` and
 * `modelled`, for the same reason.
 */
export const UK_SPELLINGS: readonly { uk: RegExp; us: string }[] = [
  { uk: /\bfulfil(s|ment)?\b/i, us: "fulfill" },
  { uk: /\bfavour(s|ed|ing|able|ably)?\b/i, us: "favor" },
  { uk: /\bbehaviour(s|al)?\b/i, us: "behavior" },
  { uk: /\bcolour(s|ed|ing)?\b/i, us: "color" },
  { uk: /\bflavour(s|ed)?\b/i, us: "flavor" },
  { uk: /\bhonour(s|ed|ing)?\b/i, us: "honor" },
  { uk: /\blicence(s|d)?\b/i, us: "license" },
  { uk: /\bdefence\b/i, us: "defense" },
  { uk: /\bcheque(s)?\b/i, us: "check" },
  { uk: /\bcatalogue(s|d)?\b/i, us: "catalog" },
  { uk: /\benrolment\b/i, us: "enrollment" },
  { uk: /\binstalment(s)?\b/i, us: "installment" },
  { uk: /\bcancelling\b/i, us: "canceling" },
  { uk: /\blabell(ed|ing)\b/i, us: "labeled" },
  { uk: /\bmodell(ed|ing)\b/i, us: "modeled" },
  { uk: /\bgrey(s|ed|ing)?\b/i, us: "gray" },
  { uk: /\b(un)?authoris(e|es|ed|ing|ation)\b/i, us: "authorize" },
  { uk: /\bcustomis(e|es|ed|ing|ation)\b/i, us: "customize" },
  { uk: /\borganis(e|es|ed|ing|ation)\b/i, us: "organize" },
  { uk: /\bsynchronis(e|es|ed|ing|ation)\b/i, us: "synchronize" },
  { uk: /\bapologis(e|es|ed|ing)\b/i, us: "apologize" },
  { uk: /\brecognis(e|es|ed|ing|able|ably)\b/i, us: "recognize" },
  { uk: /\bnormalis(e|es|ed|ing|ation)\b/i, us: "normalize" },
  { uk: /\b(de)?serialis(e|es|ed|ing|ation)\b/i, us: "serialize" },
  { uk: /\bhumanis(e|es|ed|ing)\b/i, us: "humanize" },
];

/** One UK spelling found in a string, and the US form that replaces it. */
export interface UkSpelling {
  word: string;
  us: string;
}

/**
 * PayPal's own values that spell a listed word the UK way, so Studio must
 * keep them: they are what the API sends and what an integration switches
 * on. The dispute reason `UNAUTHORISED` is the one standalone word. The
 * outcomes `RESOLVED_BUYER_FAVOUR` and `RESOLVED_SELLER_FAVOUR` need no entry,
 * because `_` is a word character and `\bfavour` never matches inside them.
 * Matched exactly and case-sensitively, so a capitalized word written for
 * emphasis is still copy and still checked.
 */
const PAYPAL_VALUES: Record<string, true> = { UNAUTHORISED: true };

/** Every UK spelling in `text`, PayPal's own values left alone. */
export function ukSpellingsIn(text: string): UkSpelling[] {
  const found: UkSpelling[] = [];
  for (const { uk, us } of UK_SPELLINGS) {
    for (const [word] of text.matchAll(new RegExp(uk.source, "gi"))) {
      if (PAYPAL_VALUES[word] !== true) found.push({ word, us });
    }
  }
  return found;
}
