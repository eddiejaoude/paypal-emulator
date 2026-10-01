/**
 * PayPal's sandbox test cards, as data.
 *
 * A card integration is only testable if the card numbers behave: one number
 * has to authenticate frictionlessly, another has to demand a 3D Secure
 * step-up, another has to be refused by the processor. PayPal publishes
 * exactly those numbers for its sandbox, and this module is a checked-in copy
 * of the tables — so the emulator answers a test number the way sandbox does,
 * and the Accounts page can show the developer which number to use without
 * sending them to a browser tab.
 *
 * Sources, all pinned in the table comments below:
 *   Test card numbers      https://developer.paypal.com/tools/sandbox/card-testing/
 *   Rejection triggers     same page, "Rejection triggers"
 *   3D Secure test cases   https://developer.paypal.com/v5/expanded/3d-secure/test-scenarios
 *   Response parameters    https://developer.paypal.com/docs/checkout/advanced/customize/3d-secure/response-parameters/
 *
 * NOT server-only: the Accounts page renders this table, the emulator reads
 * it, and both are the same list on purpose.
 */

/** PayPal's `card_brand` enum, for the brands these tables use. */
export type CardBrand =
  | "VISA"
  | "MASTERCARD"
  | "AMEX"
  | "DISCOVER"
  | "JCB"
  | "DINERS"
  | "MAESTRO"
  | "CHINA_UNION_PAY"
  | "UNKNOWN";

/**
 * The 3D Secure outcome a test card produces, in exactly the fields an order
 * read returns it in (`payment_source.card.authentication_result`).
 * https://developer.paypal.com/api/orders-v2/expanded/3d-secure
 */
export interface ThreeDSecureOutcome {
  /** `enrollment_status` — is the card enrolled at all. */
  enrollmentStatus: "Y" | "N" | "U" | "B";
  /**
   * `authentication_status` — the issuer's verdict. Absent when the lookup
   * itself never reached the issuer (PayPal's test case 6 returns an
   * enrollment status and no authentication status).
   */
  authenticationStatus?: "Y" | "N" | "U" | "A" | "C" | "R" | "D" | "I";
  /** `liability_shift` — who owns a later chargeback. */
  liabilityShift: "POSSIBLE" | "NO" | "UNKNOWN";
  /**
   * True when the issuer challenges the buyer: PayPal's step-up test cases
   * (7–9), which are the ones that produce a `payer-action` link and an
   * approval page. The frictionless cases (1–6) resolve inside the create
   * call with no buyer interaction at all.
   */
  challenge: boolean;
}

export interface TestCard {
  number: string;
  brand: CardBrand;
  /** PayPal's own scenario name, shown in the dashboard table. */
  scenario: string;
  /** The 3D Secure result this number produces, when it is a 3DS card. */
  threeDSecure?: ThreeDSecureOutcome;
}

/**
 * The plain test numbers: a successful card capture, no authentication.
 * PayPal's "Test card numbers" table, trimmed to one number per brand — the
 * others in that table behave identically, and a table nobody can read is
 * not documentation.
 */
export const SUCCESS_TEST_CARDS: readonly TestCard[] = [
  { number: "4012888888881881", brand: "VISA", scenario: "Approved" },
  { number: "4005519200000004", brand: "VISA", scenario: "Approved" },
  { number: "2223000048400011", brand: "MASTERCARD", scenario: "Approved" },
  { number: "371449635398431", brand: "AMEX", scenario: "Approved" },
  { number: "3636500000000260", brand: "JCB", scenario: "Approved" },
  { number: "36461510000039", brand: "DINERS", scenario: "Approved" },
  { number: "6304000000000000", brand: "MAESTRO", scenario: "Approved" },
  {
    number: "6200680000000004",
    brand: "CHINA_UNION_PAY",
    scenario: "Approved",
  },
];

/**
 * PayPal's nine 3D Secure test cases, United States, Visa and Mastercard.
 *
 * Cases 1–6 are FRICTIONLESS: the issuer answers during the create call and
 * the order comes back already authenticated. Cases 7–9 are STEP-UP: the
 * issuer challenges the buyer, which is what produces `PAYER_ACTION_REQUIRED`
 * and the `payer-action` link.
 *
 * The per-country tables (GB, FR, DE, IT, ES, JP, MX, CN, AU) hold different
 * numbers for the same nine outcomes; the US rows are here because the
 * emulator needs one number per outcome, not nine copies of each.
 * https://developer.paypal.com/v5/expanded/3d-secure/test-scenarios
 */
export const THREE_DS_TEST_CARDS: readonly TestCard[] = [
  {
    number: "4868719196829038",
    brand: "VISA",
    scenario: "Successful frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "Y",
      liabilityShift: "POSSIBLE",
      challenge: false,
    },
  },
  {
    number: "5329879707824603",
    brand: "MASTERCARD",
    scenario: "Successful frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "Y",
      liabilityShift: "POSSIBLE",
      challenge: false,
    },
  },
  {
    number: "4868719158130060",
    brand: "VISA",
    scenario: "Failed frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "N",
      liabilityShift: "NO",
      challenge: false,
    },
  },
  {
    number: "4868719581920723",
    brand: "VISA",
    scenario: "Attempts stand-in frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "A",
      liabilityShift: "POSSIBLE",
      challenge: false,
    },
  },
  {
    number: "4868719033482561",
    brand: "VISA",
    scenario: "Unavailable frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "U",
      liabilityShift: "NO",
      challenge: false,
    },
  },
  {
    number: "4868719081564153",
    brand: "VISA",
    scenario: "Rejected frictionless authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "R",
      liabilityShift: "NO",
      challenge: false,
    },
  },
  {
    number: "4868719488651967",
    brand: "VISA",
    scenario: "Authentication not available on lookup",
    // PayPal's case 6 returns an enrollment status and NO authentication
    // status — the lookup never reached the issuer.
    threeDSecure: {
      enrollmentStatus: "U",
      liabilityShift: "NO",
      challenge: false,
    },
  },
  {
    number: "4868719166101368",
    brand: "VISA",
    scenario: "Successful step-up authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "Y",
      liabilityShift: "POSSIBLE",
      challenge: true,
    },
  },
  {
    number: "5329879735316929",
    brand: "MASTERCARD",
    scenario: "Successful step-up authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "Y",
      liabilityShift: "POSSIBLE",
      challenge: true,
    },
  },
  {
    number: "4868719181895556",
    brand: "VISA",
    scenario: "Failed step-up authentication",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "N",
      liabilityShift: "NO",
      challenge: true,
    },
  },
  {
    number: "4868719557718580",
    brand: "VISA",
    scenario: "Step-up authentication is unavailable",
    threeDSecure: {
      enrollmentStatus: "Y",
      authenticationStatus: "U",
      liabilityShift: "NO",
      challenge: true,
    },
  },
];

/**
 * One of PayPal's rejection triggers: a value put in the card's NAME (or its
 * `address_line_1`) that makes the processor refuse the payment, with the
 * processor response code the refusal carries.
 * https://developer.paypal.com/tools/sandbox/card-testing/
 */
export interface RejectionTrigger {
  /** The literal string a request puts in `card.name`. Case-sensitive. */
  trigger: string;
  /** `processor_response.response_code`. */
  responseCode: string;
  /** PayPal's own name for the response code. */
  meaning: string;
  /**
   * The same outcome in plain words: the API Explorer's scenario list and
   * the Test Lab's rejection trigger table both read it from here.
   */
  label: string;
  /**
   * False where PayPal says not to retry the same card: the decline is about
   * the card itself, so a retry can only decline again.
   */
  retryable: boolean;
}

/**
 * Every rejection trigger PayPal documents, with its processor response code.
 * All of them return the AVS code as globally unavailable (`G`) and the CVV
 * code as not processed (`P`) — PayPal says so on the same page, and the
 * emulator does the same.
 */
export const REJECTION_TRIGGERS: readonly RejectionTrigger[] = [
  {
    trigger: "CCREJECT-REFUSED",
    responseCode: "0500",
    meaning: "DO_NOT_HONOR",
    label: "Card refused by the processor",
    retryable: true,
  },
  {
    trigger: "CCREJECT-SF",
    responseCode: "9500",
    meaning: "SUSPECTED_FRAUD",
    label: "Suspected fraud",
    retryable: false,
  },
  {
    trigger: "CCREJECT-EC",
    responseCode: "5400",
    meaning: "EXPIRED_CARD",
    label: "Expired card",
    retryable: true,
  },
  {
    trigger: "CCREJECT-IRC",
    responseCode: "5180",
    meaning: "INVALID_OR_RESTRICTED_CARD",
    label: "Invalid or restricted card",
    retryable: false,
  },
  {
    trigger: "CCREJECT-IF",
    responseCode: "5120",
    meaning: "INSUFFICIENT_FUNDS",
    label: "Insufficient funds",
    retryable: true,
  },
  {
    trigger: "CCREJECT-LS",
    responseCode: "9520",
    meaning: "LOST_OR_STOLEN",
    label: "Lost or stolen card",
    retryable: false,
  },
  {
    trigger: "CCREJECT-IA",
    responseCode: "1330",
    meaning: "INVALID_ACCOUNT",
    label: "Invalid account",
    retryable: true,
  },
  {
    trigger: "CCREJECT-BANK_ERROR",
    responseCode: "5100",
    meaning: "GENERIC_DECLINE",
    label: "Generic bank decline",
    retryable: true,
  },
  {
    trigger: "CCREJECT-CVV_F",
    responseCode: "00N7",
    meaning: "CVV2_FAILURE_POSSIBLE_RETRY_WITH_CVV",
    label: "Security code check failed",
    retryable: true,
  },
];

/** The AVS code every rejection scenario reports: globally unavailable. */
export const REJECTED_AVS_CODE = "G";
/** The CVV code every rejection scenario reports: not processed. */
export const REJECTED_CVV_CODE = "P";

/** Every documented test card, 3D Secure ones included. */
export const TEST_CARDS: readonly TestCard[] = [
  ...SUCCESS_TEST_CARDS,
  ...THREE_DS_TEST_CARDS,
];

/** The tables above, keyed by number — the lookup every helper below does. */
const BY_NUMBER: Record<string, TestCard | undefined> = Object.fromEntries(
  TEST_CARDS.map((card) => [card.number, card]),
);

/**
 * A card number as PayPal's tables spell it: digits only, because a request
 * may send it spaced or hyphenated and every lookup here is exact.
 */
const digitsOf = (raw: string): string => raw.replace(/\D/g, "");

/** The documented test card this number is, or null for any other number. */
export function testCardFor(raw: string): TestCard | null {
  return BY_NUMBER[digitsOf(raw)] ?? null;
}

/**
 * The card's brand: the documented one when the number is a test card, and
 * otherwise the brand its issuer identification number implies. PayPal
 * returns a brand for every card it accepts, so an emulator that returned
 * none for an unknown number would teach an integration to expect an absent
 * field production always sends.
 */
export function cardBrandFor(raw: string): CardBrand {
  const number = digitsOf(raw);
  const known = BY_NUMBER[number];
  if (known) return known.brand;

  if (/^4/.test(number)) return "VISA";
  if (/^3[47]/.test(number)) return "AMEX";
  if (/^3[0689]/.test(number)) return "DINERS";
  if (/^35/.test(number)) return "JCB";
  if (/^(6011|64|65)/.test(number)) return "DISCOVER";
  if (/^62/.test(number)) return "CHINA_UNION_PAY";
  if (/^(5[1-5]|2[2-7])/.test(number)) return "MASTERCARD";
  if (/^(50|5[6-9]|6[37])/.test(number)) return "MAESTRO";
  return "UNKNOWN";
}

/**
 * The last four digits PayPal echoes back in place of the number — the only
 * part of a card any emulator response, stored row or dashboard cell holds.
 */
export function lastDigitsOf(raw: string): string {
  return digitsOf(raw).slice(-4);
}

/**
 * The rejection trigger a request carries, or null. PayPal reads the trigger
 * from the card's name OR its first address line, and the match is exact and
 * case-sensitive — `ccreject-refused` is a cardholder called that, not a
 * refusal.
 */
export function rejectionTriggerFor(
  fields: Array<string | undefined>,
): RejectionTrigger | null {
  for (const value of fields) {
    if (!value) continue;
    const found = REJECTION_TRIGGERS.find((entry) => entry.trigger === value);
    if (found) return found;
  }
  return null;
}
