/**
 * The Voice rule's "US English everywhere", as the one word list both of its
 * checks read: the DOM check over the dispute row
 * (tests/component/dispute-actions-copy.test.tsx, #562) and the source scan
 * over every string, docs page and tracked root Markdown file
 * (tests/unit/copy-spelling.test.ts, #689, #744).
 * One list, so the two cannot drift into two conventions.
 *
 * The spelling classes, as the pairs that reach PayPal Emulator's copy: `-our` for
 * `-or`, `-ise`/`-isation` for `-ize`/`-ization`, `-ce` for `-se`, `-ogue`
 * for `-og`, `grey` for `gray`, and the `-l`/`-ll` pairs (`fulfil` for
 * `fulfill`, `labelled` for `labeled`). A word list rather than a pattern,
 * because `/\w+our\b/` also matches "your", "four" and "hour".
 *
 * Two `cancel` forms are deliberately absent. `cancelled` is a US spelling
 * (Merriam-Webster lists it beside `canceled`), and PayPal's own values spell
 * it that way (`BILLING.SUBSCRIPTION.CANCELLED`, the subscription, invoice and
 * tracker status `CANCELLED`), so copy that names those states matches the API
 * it mirrors. `cancellation` is the only spelling in US English. `cancelling`
 * has no PayPal value behind it, so it is banned, and so are `labelled` and
 * `modelled`, for the same reason.
 */

/**
 * Replaces the UK part of a matched word with the US one, keeping the rest
 * of the word (prefix, inflection, capitals) as written, so a finding names
 * the exact word to type: `Unauthorised` gives `Unauthorized`, `honoured`
 * gives `honored`, `DESERIALISATION` gives `DESERIALIZATION`. The replaced
 * part is never a word's first letter, so it is upper case only when the
 * whole word is.
 */
function swap(ukPart: RegExp, usPart: string): (word: string) => string {
  return (word) =>
    word.replace(ukPart, (part) =>
      part !== part.toLowerCase() ? usPart.toUpperCase() : usPart,
    );
}

const ourToOr = swap(/our/i, "or");
const isToIz = swap(/is(?=(e|es|ed|ing|ation|able|ably)$)/i, "iz");
const ceToSe = swap(/ce(?=s?$|d$)/i, "se");
const doubleL = swap(/l(?=ment|s?$)/i, "ll");
const singleL = swap(/ll/i, "l");

const UK_SPELLINGS: readonly {
  uk: RegExp;
  toUs: (word: string) => string;
}[] = [
  { uk: /\bfulfil(s|ment)?\b/i, toUs: doubleL },
  { uk: /\bfavour(s|ed|ing|able|ably)?\b/i, toUs: ourToOr },
  { uk: /\bbehaviour(s|al)?\b/i, toUs: ourToOr },
  { uk: /\bcolour(s|ed|ing)?\b/i, toUs: ourToOr },
  { uk: /\bflavour(s|ed)?\b/i, toUs: ourToOr },
  { uk: /\bhonour(s|ed|ing)?\b/i, toUs: ourToOr },
  { uk: /\blicence(s|d)?\b/i, toUs: ceToSe },
  { uk: /\bdefence\b/i, toUs: ceToSe },
  { uk: /\bcheque(s)?\b/i, toUs: swap(/que/i, "ck") },
  { uk: /\bcatalogue(s|d)?\b/i, toUs: swap(/ue(?=s?$)|u(?=ed$)/i, "") },
  { uk: /\benrolment\b/i, toUs: doubleL },
  { uk: /\binstalment(s)?\b/i, toUs: doubleL },
  { uk: /\bcancelling\b/i, toUs: singleL },
  { uk: /\blabell(ed|ing)\b/i, toUs: singleL },
  { uk: /\bmodell(ed|ing)\b/i, toUs: singleL },
  { uk: /\bgrey(s|ed|ing)?\b/i, toUs: swap(/ey/i, "ay") },
  { uk: /\b(un)?authoris(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\bcustomis(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\borganis(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\bsynchronis(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\bapologis(e|es|ed|ing)\b/i, toUs: isToIz },
  { uk: /\brecognis(e|es|ed|ing|able|ably)\b/i, toUs: isToIz },
  { uk: /\bnormalis(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\b(de)?serialis(e|es|ed|ing|ation)\b/i, toUs: isToIz },
  { uk: /\bhumanis(e|es|ed|ing)\b/i, toUs: isToIz },
];

/** One UK spelling found in a string, and the US word that replaces it. */
export interface UkSpelling {
  word: string;
  us: string;
}

/**
 * PayPal's own values that spell a listed word the UK way, so PayPal Emulator must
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
  for (const { uk, toUs } of UK_SPELLINGS) {
    for (const [word] of text.matchAll(new RegExp(uk.source, "gi"))) {
      if (PAYPAL_VALUES[word] !== true) found.push({ word, us: toUs(word) });
    }
  }
  return found;
}
