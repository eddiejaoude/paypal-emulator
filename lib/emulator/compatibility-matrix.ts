/**
 * What the evidence says about each operation the emulator serves, per
 * operation, in one place both the docs page and its guard read.
 *
 * The shape is the one lib/emulator/idempotent-replay.ts already uses: the
 * data lives under lib/, `app/docs/compatibility/page.mdx` renders it through
 * components/docs/compatibility-matrix.tsx, and
 * tests/unit/emulator-compatibility-matrix.test.ts holds it to the router and
 * to the contract suite. A second convention for the same job would mean two
 * places to look when a row is wrong.
 *
 * WHAT IS DERIVED, and therefore cannot go stale:
 *
 *   • request validation — `findOperation` is asked, per row, at import. A row
 *     the vendored slices resolve reads "vendored OpenAPI" whatever the row
 *     claims, and the guard fails the claim rather than the page printing it.
 *   • the replay differences — `replayRuleFor` is asked, per row, so an
 *     operation whose `PayPal-Request-Id` replay is PayPal Emulator's approximation
 *     says so here without a second copy of that table's reasoning.
 *   • every count the page prints, computed at render from these rows.
 *
 * WHAT IS HAND-MAINTAINED, in the sense
 * tests/support/hand-maintained-routes.ts means it: the rows themselves, the
 * ungated declaration, the recorded differences, the contract-scenario names,
 * the recorded drift fields, and the sandbox comparisons. Nothing below is
 * read out of the router, and an operation added to the router and to no row
 * is unheld until the guard is run: that guard dispatches every row and reads
 * the hand-maintained route list, so it closes both directions of the
 * bijection and neither more nor less (the route list's own header says why
 * that is not the same as reading the router).
 *
 * WHAT NOTHING HOLDS, written down because the first review of this file
 * found exactly this rot in two rows: the CONTENT of a sandbox comparison.
 * The guard checks that a comparison cites a commit every clone of `main` has
 * (on `origin/main`'s history, or reached by an `evidence/*` tag) and a real
 * date that is not in the future. It checks nothing about whether that run is
 * the LATEST one, what the run actually compared, or whether a later run has
 * since disagreed with it. When the next credentialed run lands, every record
 * in this file has to be re-read by a human against that run's output.
 *
 * MISSING EVIDENCE IS THE WORDS "not verified". Never a blank, never a dash.
 * A cell reading `not verified` says the repository records no evidence for
 * it, not that there is nothing to record, and the guard refuses a cell that
 * renders empty or carries a dash as a value.
 */

import { findOperation } from "@/lib/emulator/openapi";
import {
  DEFAULT_REPLAY_RULE,
  replayRuleFor,
} from "@/lib/emulator/idempotent-replay";

/** The words a cell with no evidence behind it prints. */
export const NOT_VERIFIED = "not verified";

/** What stands between a request and its handler. */
export type ValidationSource = "vendored-openapi" | "handwritten" | "none";

/** How each source reads on the page. */
export const VALIDATION_LABELS: Record<ValidationSource, string> = {
  "vendored-openapi": "vendored OpenAPI",
  handwritten: "handwritten",
  none: "none",
};

/**
 * Why the spec gate does not validate a route, and what does instead.
 * `handwritten` means the handler owns its own refusals; `none` means the
 * request reaches the store with nothing in front of it but the bearer gate.
 */
export interface UngatedValidation {
  readonly validation: "handwritten" | "none";
  readonly why: string;
}

/** A credentialed run that compared this operation against PayPal's sandbox. */
export interface SandboxComparison {
  readonly kind: "compared";
  /**
   * Short sha the run is evidence for. Every clone of `main` must have it: on
   * `origin/main`'s history, or reached by an `evidence/<sha>` tag
   * (CONTRIBUTING.md, "Citing a run's commit"). A commit on the pull
   * request's own branch does not count, because the squash merge drops it.
   */
  readonly commit: string;
  /** ISO date, Europe/London, as the run recorded it. */
  readonly date: string;
  /** What was compared, what was not, and where the run is written down. */
  readonly what: string;
}

/** No credentialed run has compared this operation. */
export interface SandboxUnverified {
  readonly kind: "not-verified";
  /** Why not, where the repository records a reason. */
  readonly why: string | null;
}

export type SandboxEvidence = SandboxComparison | SandboxUnverified;

/** One row, as a person typed it. */
interface MatrixSource {
  /** Method and path template, e.g. `POST /v2/checkout/orders/{id}/capture`. */
  readonly operation: string;
  /** Null when the vendored slices gate it, which the guard checks. */
  readonly ungated: UngatedValidation | null;
  /** Differences from PayPal that are decisions, each one a sentence. */
  readonly differences: readonly string[];
  /** Contract scenarios whose steps call this operation, by name. */
  readonly scenarios: readonly string[];
  /**
   * Projections a contract step records a `knownDrift` entry for on this
   * operation. The note itself stays in lib/emulator/known-drift.ts, so there
   * is one copy of it.
   */
  readonly driftFields: readonly string[];
  readonly sandbox: SandboxEvidence;
}

export interface MatrixRow {
  readonly operation: string;
  readonly method: string;
  /** Path segments; a braced segment (`{id}`) matches any one segment. */
  readonly segments: readonly string[];
  /** The PayPal API this operation belongs to, as the emulator page names it. */
  readonly family: MatrixFamily;
  /**
   * Every row is served offline: that is what being a row means, and the
   * guard dispatches each one against the router to keep it true. The
   * operations PayPal Emulator does NOT serve are the ones with no row, listed by name
   * on `/docs/emulator`.
   */
  readonly servedOffline: boolean;
  /** Derived from `findOperation`, not from the row's own claim. */
  readonly validation: ValidationSource;
  readonly ungated: UngatedValidation | null;
  /** The recorded differences, plus the ones the replay table already holds. */
  readonly differences: readonly string[];
  readonly scenarios: readonly string[];
  readonly driftFields: readonly string[];
  readonly sandbox: SandboxEvidence;
}

// ─── The runs the sandbox column cites ───────────────────────────────────────
//
// One record per run rather than one per row, so twenty rows citing the same
// run cannot disagree about what it was. The LATEST run that touched a step
// is the one its row cites: a superseded run is not evidence about today's
// tree, and citing run three after run four had re-executed every one of its
// steps is the mistake the first review of this file caught twice.
//
// A cited commit is one this repository CONTAINS, which the guard checks.
// That is not the same as the commit a run was executed at: PR #315 ran at
// its pre-rebase head, which no ref reaches and a fresh clone does not have,
// so the record cites the merge carrying that tree and names the executed
// head in its prose. Review caught the first version citing the unreachable
// one, where the guard failed on a fresh clone and passed here only because
// this checkout still held the object.
//
// The three run-five records below are in exactly that position and cannot
// fix it themselves: they cite f6a31c0, PR #389's branch head, which is the
// only commit carrying the tree those runs measured, and a record cannot
// cite its own future squash sha. #391 repoints them the moment #389 lands,
// and holds the options, including merging #389 as a merge commit so the
// citation stays true without a second PR.

const CONTRACT_RUN_FIVE: SandboxComparison = {
  kind: "compared",
  commit: "f6a31c0",
  date: "2026-09-13",
  what:
    "credentialed contract run five (PR #389, executed at f6a31c0): TWO " +
    "consecutive runs, 34 of 34 scenario steps compared each time and this " +
    "step's projected fields exact in both, against the scenarios in " +
    "tests/contract/support/scenarios.ts. The suite reported 37 tests, the " +
    "three extra being the contract runner's own data-directory guards from " +
    "#312. It supersedes run four (e2a9a51, 2026-09-08, 34 of 34), every " +
    "step of which ran again here. Run four's record noted a later run the " +
    "same day failing on the list plans step, which was the account's first " +
    "page rather than a difference from PayPal: that step now asks for one " +
    "product's plans (#314), and the second run here is what proves it, " +
    "because it listed an account the first run had just added a plan to",
};

const SUBSCRIPTION_CAPTURE_RUN_FIVE: SandboxComparison = {
  kind: "compared",
  commit: "f6a31c0",
  date: "2026-09-13",
  what:
    "credentialed contract run five (PR #389, executed at f6a31c0) ran the " +
    "three subscription-capture steps green in both consecutive runs, with " +
    "the differences on error.details, links and keyPaths printed as known " +
    "rather than matched, and no other difference printed. The steps' " +
    "refusal vocabulary was measured on sandbox in #228 and re-measured in " +
    "#264. The `/amount/value` rule was probed by hand for #718 on " +
    "2026-10-02 (every value twice; #318 recorded the negative pair and " +
    "#611 re-probed it): a negative, empty, blank or non-numeric value " +
    "(`-29.00`, `-0`, `-1e3`, `abc`) is 400 with the details " +
    "INVALID_PARAMETER_VALUE and INVALID_CAPTURE_AMOUNT together, and `0` " +
    "or `0.00` is INVALID_CAPTURE_AMOUNT alone, all now as the emulator " +
    "answers; a positive value that is only badly formatted (`29.000`, " +
    "`1e3`) is INVALID_PARAMETER_VALUE alone. Sandbox's order between the " +
    "two details is not stable, and the emulator always sends " +
    "INVALID_PARAMETER_VALUE first",
};

/**
 * The credentialed runs that first reached the money path (#624). A CAPTURE
 * order paid with a card captures in its create call at sandbox, so the
 * Orders v2 scenario now follows that capture through a read, a tracker and
 * a refund. Each run sent all 23 Orders v2 steps to sandbox.
 *
 * Six runs, all on #624's branch and all on 2026-10-01 (UTC, as the date
 * guard reads it). Four on the working tree that became the branch's first
 * commit, 2ef74a40 (its steps and known-drift entries were committed as
 * run; only prose changed after): the first two, before the known-drift
 * entries existed, printed the differences the entries now carry, identical
 * in both; the last two, with the entries and the card the steps now send,
 * passed 22 of 23. Two more at 23:14 and 23:15 UTC, executed at 713fb39
 * with a clean tree, after review moved the capture and tracker id checks
 * into the steps' assertions: 22 of 23 again, the same one failing. That
 * one is the order patch whose `path` is not a string, on the
 * `details[].value` difference #612 closed.
 *
 * 713fb39 is the executed head and is named in the prose, as the header
 * comment above describes for PR #315. It is not the cited commit, because
 * a branch head does not survive a squash merge and the guard needs a
 * commit `main` contains. The citation is 0ac8d11, the main commit the
 * branch was cut from: the nearest commit `main` is sure to contain, though
 * it carries none of the steps the runs measured. The run-five records took
 * the other route (cite the head, merge with a merge commit, #391); that
 * choice belonged to the merge, not to this record, and the squash-only
 * ruleset on `main` (#1452) has since closed it: cite a commit `main`
 * contains.
 */
const ORDERS_RUN_624 = {
  commit: "0ac8d11",
  date: "2026-10-01",
  run:
    "credentialed Orders v2 runs for #624 (executed at 713fb39, that " +
    "issue's branch head, and cited at 0ac8d11, the main commit it was cut " +
    "from): two consecutive runs, green on every step named here, after " +
    "four earlier the same day that measured the known drift",
} as const;

/**
 * The credentialed runs that closed the card money path's drift (#693).
 * Every one on 2026-10-02 (UTC), on #693's branch, cut from 46f67a5:
 *
 *   • at the base, the Orders v2 scenario passed 24 of 25 steps with #624's
 *     known drift printed as known, and a probe (no step carries it) read
 *     what the scenario does not: the order and the capture after a tracker,
 *     the capture after a full refund, a refund larger than the capture,
 *     and the same card sent without a billing address;
 *   • with the emulator fixed and the entries not yet rewritten, the three
 *     card steps that answer with the order printed only the account and
 *     risk-engine fields, and the capture read, the refund read and the
 *     second refund failed on their now-stale entries, as the suite is
 *     built to;
 *   • with the entries rewritten, 24 of 25 again, every card step green;
 *   • after main's #691 (1bf9ada) was merged into the branch, bringing the
 *     card authorization steps, 30 of 31: the card AUTHORIZE create carries
 *     `intent` and the amount too, and what its steps still print is the
 *     authorization's own drift, recorded against #791.
 *
 * The one failure in every run is the order patch whose `path` is not a
 * string, on the `details[].value` difference #612 tracks, the same step
 * #624's runs failed. Cited at 46f67a5 for the reason ORDERS_RUN_624 gives:
 * a branch head does not survive a squash merge.
 */
const ORDERS_RUN_693 = {
  commit: "46f67a5",
  date: "2026-10-02",
  run:
    "credentialed Orders v2 runs for #693 (executed on that issue's branch " +
    "and cited at 46f67a5, the main commit it was cut from): green on every " +
    "step named here, with the remaining differences recorded as known drift",
} as const;

/**
 * The credentialed runs that measured the PayPal wallet named in
 * `payment_source` (#838), all on 2026-10-08 (UTC) on #838's branch, cut
 * from f4e9d82:
 *
 *   • three runs of the three new steps alone (`-t payment_source.paypal`),
 *     each with a fresh run id: the first two read sandbox's answers (a
 *     200 create with no `create_time`, a read with no `payer` or
 *     `update_time`, and ORDER_NOT_APPROVED on the capture) while the
 *     emulator was changed to match, the third compared all three exact;
 *   • one run of the whole Orders v2 scenario at c287c5e, the branch's
 *     second commit: 37 of 37 green, the remaining differences printed as
 *     the known drift lib/emulator/known-drift.ts already records.
 *
 * Cited at f4e9d82 for the reason ORDERS_RUN_624 gives: a branch head does
 * not survive a squash merge. The three rows the new steps call cite it, as
 * the latest run of every one of their steps; the other Orders v2 rows keep
 * the records that describe their own differences, which this run printed
 * unchanged.
 */
const ORDERS_RUN_838 = {
  commit: "f4e9d82",
  date: "2026-10-08",
  run:
    "credentialed Orders v2 runs for #838 (executed at c287c5e on that " +
    "issue's branch, and cited at f4e9d82, the main commit it was cut " +
    "from): the whole scenario, 37 of 37 steps green, with the remaining " +
    "differences printed as known drift",
} as const;

const ORDERS_CREATE_RUN_838: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_838.commit,
  date: ORDERS_RUN_838.date,
  what:
    `${ORDERS_RUN_838.run}. A create naming payment_source.paypal with ` +
    "experience_context, with Prefer return=representation, and its read " +
    "compared exact: the create is 200, not 201, PAYER_ACTION_REQUIRED " +
    "with only self and payer-action links and no create_time; the read is " +
    "PAYER_ACTION_REQUIRED with a create_time and no payer or update_time. " +
    "The create with no payment_source (the approve-link create), its " +
    "replay and its read still compare exact, as they have since run five " +
    "(f6a31c0, 2026-09-13); no step replays the payment_source.paypal " +
    "create. The card create and " +
    "its read agree on status, links and key paths but three that are the " +
    "sandbox account's and its risk engine's rather than the order's " +
    "(`bin_details`, `soft_descriptor` and `supplementary_data.risk`), " +
    "recorded as deliberate known drift since #693. The capture inside " +
    "carries the processor's verdict and the network's reference, is " +
    "NOT_ELIGIBLE for seller protection, and the order names no payer, as " +
    "at sandbox. The card AUTHORIZE create, sent twice, agrees on status, " +
    "links (`self` alone), `intent` and the amount; the authorization " +
    "inside differs on key paths recorded as known drift (#791)",
};

const ORDERS_CAPTURE_RUN_838: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_838.commit,
  date: ORDERS_RUN_838.date,
  what:
    `${ORDERS_RUN_838.run}. Three refusals, all exact: 422 ` +
    "ORDER_NOT_APPROVED on an order nobody approved, the same 422 " +
    "ORDER_NOT_APPROVED (not PAYER_ACTION_REQUIRED) on a payment_source.paypal " +
    "order before the buyer acts at payer-action, and 422 " +
    "ORDER_ALREADY_CAPTURED on a card order that captured in its create " +
    "call. A successful capture through this route is not compared: it " +
    "needs the buyer approval sandbox has no headless way to give, and a " +
    "card order never reaches it because the create call captures",
};

const MONEY_PATH_RUN_693: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_693.commit,
  date: ORDERS_RUN_693.date,
  what:
    `${ORDERS_RUN_693.run}. On a capture made by a card create (the Visa ` +
    "`4012888888881881` from PayPal's sandbox test card list, as " +
    'CONTRIBUTING.md "The money path" says): the capture read, a full ' +
    "refund, the refund read and a second refund refused 422 " +
    "CAPTURE_FULLY_REFUNDED, all exact on status, error name, details, " +
    "links and key paths. The capture read carries `payee` and " +
    "`supplementary_data`, the refund read a `payer`, and this route's " +
    "`information_link` no `method`, which a probe in the same runs found " +
    "on REFUND_AMOUNT_EXCEEDED too",
};

/**
 * The credentialed Orders v2 run for #912, on 2026-10-09 (UTC): the whole
 * scenario, 50 of 50 steps green, executed at bd577f6 on that issue's
 * branch with only documentation copy and an error card's text uncommitted
 * (neither is read by the suite). Cited at 0a663b9, the main commit the
 * branch was cut from, for the reason ORDERS_RUN_624 gives. A probe by hand
 * the same day, on JPY, USD, HUF and TWD card captures, measured what the
 * two new steps do not (tests/unit/emulator-money-path.test.ts lists it).
 */
const ORDERS_RUN_912 = {
  commit: "0a663b9",
  date: "2026-10-09",
  run:
    "credentialed Orders v2 run for #912 (executed at bd577f6 on that " +
    "issue's branch, and cited at 0a663b9, the main commit it was cut " +
    "from): the whole scenario, 50 of 50 steps green, with the remaining " +
    "differences printed as known drift",
} as const;

const REFUND_RUN_912: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_912.commit,
  date: ORDERS_RUN_912.date,
  what:
    `${ORDERS_RUN_912.run}. On the card create's USD capture, two refusals ` +
    "and then the steps MONEY_PATH_RUN_693 first compared, all exact on " +
    "status, error name, details, links and key paths: a JPY 10.5 refund " +
    "is 422 DECIMALS_NOT_SUPPORTED on /amount/value, not the currency " +
    "mismatch, a USD 10.000 refund is 422 DECIMAL_PRECISION, not the " +
    "DECIMALS_NOT_SUPPORTED Orders v2 create answers it, a full refund is " +
    "201 and a second refund is 422 CAPTURE_FULLY_REFUNDED. Measured by " +
    "hand the same day: on JPY, HUF and TWD captures a non-zero decimal " +
    "digit, or three or more places, is DECIMALS_NOT_SUPPORTED, while JPY " +
    "10.0 and 10.00 refund 10",
};

const TRACK_RUN_693: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_693.commit,
  date: ORDERS_RUN_693.date,
  what:
    `${ORDERS_RUN_693.run}. A tracker added to a capture made by a card ` +
    "create answers 201 with the order as a read reports it and the " +
    "tracker under `purchase_units[].shipping.trackers[]`, with " +
    "`notify_payer` and no timestamps, on both surfaces. The order differs " +
    "only on the read's deliberate known drift (the account's and the risk " +
    "engine's fields). The capture_id rule measured for PR #259 (7ae0cf7, " +
    '2026-09-06) still holds: sandbox refuses capture_id "CAP-PAYPAL-EMULATOR-1" ' +
    "with INVALID_REQUEST /capture_id INVALID_PARAMETER_SYNTAX, and the " +
    "vendored slice drops that pattern on purpose so the emulator's own " +
    "readable capture ids stay trackable (lib/emulator/openapi/specs/README.md)",
};

/**
 * The credentialed contract run that closed #612, executed at 35c974e, that
 * issue's fix commit, with a clean tree. It re-executed every patch step on
 * the plan, product and order routes, so it is the latest run each of those
 * three rows can cite; the records they cited before (run six for the plan,
 * the #418 probe for the product, the #318 run for the order) are folded
 * into the three records below as the history those rows carry. The run
 * failed two steps on other routes, both open at the time: the webhook
 * patch with a non-string `path` (#613, since closed through #704) and the
 * invoice create, which the contract app has no scope for (#416).
 *
 * 35c974e is the executed head and is named in the prose, as
 * ORDERS_RUN_624 does for 713fb39. It is not the cited commit, because a
 * branch head does not survive a squash merge and the guard needs a commit
 * `main` contains. The citation is 0ac8d11, the main commit the branch was
 * cut from and 35c974e's parent: the nearest commit `main` is sure to
 * contain, though it carries none of the fix the run measured.
 */
const PLAN_PATCH_RUN_612: SandboxComparison = {
  kind: "compared",
  commit: "0ac8d11",
  date: "2026-10-01",
  what:
    "this route's seven patch steps, run credentialed for #612 (executed at " +
    "35c974e, that issue's fix commit, and cited at 0ac8d11, the main " +
    "commit its branch was cut from). `move` and `copy` are `422 " +
    "UNPROCESSABLE_ENTITY /0/op " +
    "UNSUPPORTED_PATCH_OPERATION` on both surfaces and now compare exact: " +
    "sandbox echoes the refused op as `details[].value` (`move`, `copy`), " +
    "which the run of 2026-10-01 at 3e2daec was the first to show and the " +
    "emulator now sends too. A `replace` carrying a wrong-typed `from` is " +
    "`204` on both, which is why the slice hands `patch.from` to the " +
    "handler. An empty patch array is `204` on both. A `path` that is not a " +
    "string is `400 /0/path INVALID_PATCH_PATH` on both. A member that is " +
    "not an object is `400 /0 MALFORMED_REQUEST_JSON` on both, with the " +
    "`links` and keyPaths differences printed as known drift. An `op` " +
    "outside the document's six is `400 INVALID_REQUEST` at `/0/op` on " +
    "both, MALFORMED_REQUEST_JSON at sandbox where the emulator says " +
    "INVALID_PARAMETER_VALUE, printed as known drift with `links` and " +
    "keyPaths. Those readings were first measured in #257 and #418 " +
    "(c2971cc, 2026-09-15) and this run found every one unchanged",
};

const PRODUCT_PATCH_RUN_612: SandboxComparison = {
  kind: "compared",
  commit: "0ac8d11",
  date: "2026-10-01",
  what:
    "this route's three patch steps, run credentialed for #612 (executed at " +
    "35c974e, that issue's fix commit, and cited at 0ac8d11, the main " +
    "commit its branch was cut from), all exact with no difference " +
    "printed. A `replace` of the " +
    "description and an empty patch array are `204` on both surfaces, and " +
    "`move` is `422 UNPROCESSABLE_ENTITY /0/op " +
    "UNSUPPORTED_PATCH_OPERATION` on both with the refused op echoed as " +
    "`details[].value`, which sandbox began sending by the run of " +
    "2026-10-01 at 3e2daec and the emulator now sends too. The #418 " +
    "probe's other reading for this route (c2971cc, 2026-09-15), a member " +
    "that is not an object answering `400 /0 MALFORMED_REQUEST_JSON`, has no " +
    "contract step and was not re-measured",
};

/**
 * The same #612 run on the order route. It supersedes the run executed for
 * #318 at 3e2daec (2026-10-01), the run that judged the orders patch
 * prediction #418's probe (c2971cc) left open and found the `value`
 * difference this run closes; what that run measured is kept in the prose
 * below.
 */
const ORDERS_PATCH_RUN_612: SandboxComparison = {
  kind: "compared",
  commit: "0ac8d11",
  date: "2026-10-01",
  what:
    "this route's five patch steps, run credentialed for #612 (executed at " +
    "35c974e, that issue's fix commit, and cited at 0ac8d11, the main " +
    "commit its branch was cut from). A `path` that is not a string is " +
    "`422 UNPROCESSABLE_ENTITY " +
    "path INVALID_JSON_POINTER_FORMAT` on both surfaces and now compares " +
    'exact: sandbox echoes the offending input as `details[].value` ("42" ' +
    "for `path: 42`), which the #318 run (3e2daec, the same day) was the " +
    "first to show and the emulator now sends too. The empty patch array " +
    "and the `replace` carrying `from: 42` compare exact, `204` on both. An " +
    "unpublished `op` is `400 INVALID_REQUEST` on both, with the pointer " +
    "still differing, `/op` at sandbox where the emulator says `/0/op`, " +
    "printed as known drift. A member that is not an object is `400 /0 " +
    "MALFORMED_REQUEST_JSON` on both, and the `value` the emulator echoes " +
    "in that refusal's detail and sandbox omits stays recorded under " +
    "keyPaths. The #318 run is also the one that retired that step's " +
    "`links` entry, #418's prediction, as stale: sandbox sends " +
    "`information_link` on that refusal as the emulator does. The #418 " +
    "probe's other readings for this route (c2971cc, 2026-09-15) still " +
    "hold, and #624's credentialed runs on 2026-10-01 sent all five steps " +
    "again and printed the #318 run's answers",
};

/**
 * The webhook patch measured end to end for #692, after #613 had
 * re-measured its non-string `path` (the credentialed run of 2026-10-01 for
 * #318 failed that step on the SANDBOX side, because #418's
 * `/0/path INVALID_PATCH_PATH` was no longer what sandbox answered). Cited by
 * the webhook patch row, whose latest evidence it is. The commit is the
 * emulator tree the probe found disagreeing, which is the one #692's branch
 * was cut from.
 */
const WEBHOOK_PATCH_PROBE: SandboxComparison = {
  kind: "compared",
  commit: "46f67a5",
  date: "2026-10-02",
  what:
    "this route's refusals and its `add`, measured credentialed by hand for " +
    "#692 (against 46f67a5, three probe rounds for the five rows #692 " +
    "named and for `/id`, `/event_types` and `path: {}`, one or two for the " +
    "rest, the same answer every round). A member that cannot be " +
    "applied, such as a `replace` of `/nope` or of the non-pointer `url`, " +
    "is the legacy `400 INVALID_WEBHOOK_PATCH_REQUEST` with an empty " +
    "`details[]`; `add` on `/url` or `/event_types` is a `200` that applies " +
    "the value; an `op` outside the enum is `400 INVALID_REQUEST /0/op " +
    "MALFORMED_REQUEST_JSON` with `links: []`; a url or event type list " +
    "sandbox will not store is `400 VALIDATION_ERROR` with prose issues; " +
    "and a patch that leaves the endpoint as it was, `/id` included, is " +
    "`400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`. The emulator now answers every " +
    "one of those, and the four contract steps that send them passed a " +
    "credentialed run on #692's branch with every webhook step green. The " +
    "same probe measured the rows #760 answers: `add /event_types/-` " +
    "appends and `replace /event_types/0/name` renames (both `200`); a " +
    "member with no `op`, a `remove` of `/nope` and a failed `test` are " +
    "`400 INVALID_WEBHOOK_PATCH_REQUEST`; a `remove` of `/id` and a `move` " +
    "or `copy` of `/url` onto itself are the no-change. An unknown event " +
    "name (`NOT.A.REAL.EVENT`) is `400 VALIDATION_ERROR` " +
    '`event_types[0].name` "Not a valid event name" there; the emulator ' +
    "accepts one, a difference #760 chose to record, and #1146 owns " +
    "refusing it. #613's probe " +
    "(0ac8d11, 2026-10-01) measured the non-string `path`, which this " +
    "probe's `path: {}` re-read with its `links: []`; #418's probe " +
    "(c2971cc, 2026-09-15) the no-op code; contract run five (f6a31c0, " +
    "2026-09-13) the successful url replace. All three still hold",
};

const SUBSCRIPTION_PATCH_RUN_SIX: SandboxComparison = {
  kind: "compared",
  commit: "c2971cc",
  date: "2026-09-15",
  what:
    "two rows, both measured credentialed (executed at c2971cc). #257: a " +
    "patch member with no `op` answers 400 INVALID_REQUEST `/0/op " +
    "MISSING_REQUIRED_PARAMETER` on both surfaces, exact, with no " +
    "difference printed. #418, the same three probe rounds: an empty patch " +
    "array answers `204 No Content`, which this handler refused 422 " +
    "INVALID_PARAMETER_VALUE, and the measurement pins the ORDER of two " +
    "rules as well as the answer, because the subscription the probe " +
    "created was APPROVAL_PENDING and a well-formed patch of one answers " +
    "404 INVALID_RESOURCE_ID at sandbox (#257) where this emulator answers " +
    "422 SUBSCRIPTION_STATUS_INVALID: so a no-op is decided in front of the " +
    "state, and the handler now answers it in that order. Nothing else " +
    "about this operation is compared, for the reason those two answers " +
    "give: only the body layer is reachable from a suite that cannot make a " +
    "subscription ACTIVE, so `move` and `copy` are pinned offline in " +
    "tests/unit/emulator-subscriptions-plans.test.ts instead",
};

const PAYOUT_ENVELOPE_PROBE: SandboxComparison = {
  kind: "compared",
  commit: "7ae0cf7",
  date: "2026-09-06",
  what:
    "the refusal envelope only, measured credentialed (PR #259): sandbox " +
    "answers a payout schema violation VALIDATION_ERROR with prose " +
    "details[].issue strings, where this emulator answers INVALID_REQUEST " +
    "with issue names, so the envelope itself is a recorded difference and " +
    "is why the family stays ungated. The run is quoted in " +
    "scripts/vendor-openapi.mjs and in lib/emulator/handlers/payouts.ts",
};

const INVOICE_QR_PROBE: SandboxComparison = {
  kind: "compared",
  commit: "7ae0cf7",
  date: "2026-09-06",
  what:
    "three rules only, measured credentialed (PR #259): sandbox enforces no " +
    "integer constraint on width or height at all, answering 200 to width " +
    '"200" and to width 200.5, and names a width below its minimum /width ' +
    "INVALID_INTEGER_MIN_VALUE where this emulator answers " +
    "INVALID_PARAMETER_VALUE. On qr_config.action the two agree: blank, " +
    "whitespace and bogus are all /action INVALID_PARAMETER_SYNTAX on both " +
    "sides. Nothing else about this operation has been compared " +
    "(lib/emulator/handlers/invoicing.ts, and " +
    "lib/emulator/openapi/specs/README.md)",
};

const INVOICE_BODY_PROBE: SandboxComparison = {
  kind: "compared",
  commit: "7ae0cf7",
  date: "2026-09-06",
  what:
    "four of this operation's answers only, measured credentialed (PR " +
    "#259): sandbox answers 201 to an invoice with no items, to one with no " +
    'recipients, to detail.currency_code "usd" and to a blank item name ' +
    "(storing it as a space). This emulator refused all four until #265 " +
    "and now answers 201 to each, which the Invoicing v2 contract scenario " +
    "sends every run; no credentialed run has executed that scenario yet. A " +
    "numeric item quantity is accepted on both sides: the vendored slice " +
    "hands that property to the handler, which takes 2 as sandbox does. " +
    "Nothing else about this operation has been compared " +
    "(lib/emulator/handlers/invoicing.ts)",
};

/**
 * The credentialed runs that first reached the authorization path (#691). A
 * card AUTHORIZE order authorizes in its create call at sandbox, as a card
 * CAPTURE order captures in its, so once the emulator did the same the
 * Orders v2 scenario could follow an authorization through a read, a
 * capture and a void, and send the `/authorize` that sandbox refuses.
 *
 * Three runs, all on 2026-10-02, each sending all 29 Orders v2 steps. The
 * first two ran on the working tree that became #691's first two commits:
 * the first, before the known-drift entries existed, printed the
 * differences they now carry, and the second passed 28 of 29 with them.
 * The third ran at d1ff0eb, the second commit, with a clean tree, and
 * passed the same 28. The one failing step each time is the order patch
 * whose `path` is not a string, on the `details[].value` difference #612
 * closed, as in #624's runs.
 *
 * Cited at 46f67a5, the main commit #691's branch was cut from, for the
 * reason ORDERS_RUN_624 gives: a branch head does not survive a squash
 * merge, and the guard needs a commit `main` contains.
 */
const ORDERS_RUN_691 = {
  commit: "46f67a5",
  date: "2026-10-02",
  run:
    "credentialed Orders v2 runs for #691 (executed at d1ff0eb, that " +
    "issue's branch, and cited at 46f67a5, the main commit it was cut " +
    "from): every Orders v2 step sent to sandbox, the six card " +
    "authorization steps among them, green on every step named here",
} as const;

const ORDER_AUTHORIZE_RUN_691: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_691.commit,
  date: ORDERS_RUN_691.date,
  what:
    `${ORDERS_RUN_691.run}. One refusal, exact: 422 ` +
    "ORDER_ALREADY_AUTHORIZED on a card order that authorized in its create " +
    "call, which is the call PayPal's card testing page tells an " +
    "integration to make. A successful authorize through this route is not " +
    "compared: it needs the buyer approval sandbox has no headless way to " +
    "give, and a card order never reaches it because the create call " +
    "authorizes. Measured by hand the same day: on an order whose card " +
    "authorization was DENIED this route answers 201 with a new " +
    "authorization, DENIED again, as the emulator does",
};

/**
 * The credentialed Orders v2 run for #848, on 2026-10-09: the whole Orders
 * v2 scenario green against sandbox, 44 of 44, with the six steps that take
 * one 10.00 card authorization in parts. Executed with a clean tree on a
 * working commit of that issue's branch whose tree is ec22e58's, and cited
 * at b3e72ef, the main commit the branch was cut from, for the reason
 * ORDERS_RUN_624 gives. A probe by hand the
 * same morning, on 100.00 card authorizations, measured what the steps do
 * not (tests/unit/emulator-money-path.test.ts lists it).
 */
const AUTHORIZATION_PARTS_RUN_848 = {
  commit: "b3e72ef",
  date: "2026-10-09",
  run:
    "credentialed Orders v2 run for #848 (executed on the tree of ec22e58, " +
    "that issue's branch, and cited at b3e72ef, the main commit it was cut " +
    "from): every Orders v2 step sent to sandbox, green, the card " +
    "authorization steps of #691 and the six of #848 among them",
} as const;

const AUTHORIZATION_CAPTURE_RUN_848: SandboxComparison = {
  kind: "compared",
  commit: AUTHORIZATION_PARTS_RUN_848.commit,
  date: AUTHORIZATION_PARTS_RUN_848.date,
  what:
    `${AUTHORIZATION_PARTS_RUN_848.run}. A whole capture and a capture in ` +
    "parts: 4.00 with `final_capture` false answers 201 with it false, " +
    "EUR on the USD authorization is 422 AUTH_CAPTURE_CURRENCY_MISMATCH, a " +
    "total of 11.51 on 10.00 is 422 MAX_CAPTURE_AMOUNT_EXCEEDED, a final " +
    "6.00 answers 201 under a capture id of its own, and a capture after it " +
    "is 422 AUTHORIZATION_ALREADY_CAPTURED. Status, error names and links " +
    "exact; key paths recorded as known drift (#791), sandbox's empty " +
    "`seller_receivable_breakdown.exchange_rate`. Measured by hand the " +
    "same day: no `amount` captures the full authorized amount even after " +
    "a partial capture, a capture reaching the authorized amount reads " +
    "`final_capture` true, 0.00 and 10.005 are CANNOT_BE_ZERO_OR_NEGATIVE " +
    "and DECIMAL_PRECISION, and each capture's `up` link names the " +
    "authorization, as the emulator's does since #916. Measured " +
    "by hand on #691: capturing a DENIED card authorization is 422 " +
    "AUTHORIZATION_DENIED, as the emulator answers. Measured by hand on " +
    "#968 (2026-10-09), on a JPY 1000 authorization: JPY 10.5, 10.000 and " +
    "0.001, and USD 10.000, are each 422 DECIMALS_NOT_SUPPORTED on " +
    "/amount/value, not DECIMAL_PRECISION or the currency mismatch, as the " +
    "emulator answers",
};

const AUTHORIZATION_READ_RUN_848: SandboxComparison = {
  kind: "compared",
  commit: AUTHORIZATION_PARTS_RUN_848.commit,
  date: AUTHORIZATION_PARTS_RUN_848.date,
  what:
    `${AUTHORIZATION_PARTS_RUN_848.run}. An open authorization reads 200 ` +
    "CREATED and a partially captured one 200 PARTIALLY_CAPTURED, each with " +
    "its `capture` and `void` links on both surfaces. Sandbox also offers " +
    "`reauthorize`, which PayPal Emulator does not serve, and carries " +
    "`network_transaction_reference`, `payee` and `processor_response`: " +
    "both recorded as known drift (#791). Measured by hand the same day: " +
    "sandbox keeps those links on a CAPTURED or VOIDED authorization too, " +
    "as the emulator does since #917",
};

/**
 * What #691's run compared on the void, which the void row carries under
 * #847's record below. #848's run passed that step too, and measured by
 * hand that a void after a 25.00 capture of 100.00 answers 204 with the
 * authorization VOIDED (lib/emulator/handlers/payments.ts,
 * handleVoidAuthorization).
 */
const AUTHORIZATION_VOID_RUN_691: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_691.commit,
  date: ORDERS_RUN_691.date,
  what:
    `${ORDERS_RUN_691.run}. Voiding a second card authorization answers ` +
    "204 No Content, exact on both surfaces. Measured by hand the same day: " +
    "voiding a DENIED card authorization is 400 TRANSACTION_REFUSED in the " +
    "legacy envelope, which the emulator answers with empty `details` and " +
    "`links` where sandbox omits both keys",
};

/**
 * The credentialed runs that measured `Prefer` (#847), all on 2026-10-09 on
 * #847's branch, cut from 0a663b9:
 *
 *   • three probe rounds by hand on the contract app, before any step
 *     existed: every operation below asked with no header, with each return
 *     and with the malformed values lib/emulator/prefer.ts lists, plus a
 *     `/capture` and an `/authorize` after `confirm-payment-source` named a
 *     card, the one successful order capture and authorize sandbox reaches
 *     without a buyer;
 *   • the whole contract suite with the new steps: every Orders v2 and
 *     billing step green but two, whose differences the run printed and
 *     lib/emulator/known-drift.ts now records, and Invoicing v2 refused 403
 *     for the app's missing scope (#416);
 *   • the Orders v2 scenario again with those entries, every step green.
 *
 * Cited at 0a663b9 for the reason ORDERS_RUN_624 gives. Each row below
 * keeps the record it cited before, after what this run adds, because the
 * run re-ran those steps unchanged rather than replacing what they compared.
 */
const PREFER_RUN_847 = {
  commit: "0a663b9",
  date: "2026-10-09",
  run:
    "credentialed contract runs for #847 (executed on that issue's branch " +
    "and cited at 0a663b9, the main commit it was cut from): the whole " +
    "suite once and the Orders v2 scenario again, every Orders v2 and " +
    "billing step green, with the remaining differences printed as known " +
    "drift, and three probe rounds by hand the same day",
} as const;

/** A row's comparison under #847's run: what it adds, then what stood. */
function preferRun847(
  adds: string,
  before: SandboxComparison,
): SandboxComparison {
  return {
    kind: "compared",
    commit: PREFER_RUN_847.commit,
    date: PREFER_RUN_847.date,
    what: `${PREFER_RUN_847.run}. ${adds} Before it, ${before.what}`,
  };
}

const ORDERS_CREATE_RUN_847 = preferRun847(
  "A create with no Prefer answers 201 with id, status and links alone; " +
    "its replay asking for return=representation answers 200 with the " +
    "whole order; RETURN=REPRESENTATION is refused 400 INVALID_REQUEST " +
    "`prefer` INVALID_PARAMETER_VALUE: all three exact. A card AUTHORIZE " +
    "create with no Prefer answers the order with its payment source and " +
    "its units cut to reference_id and payments, the authorization inside " +
    "differing on the key paths recorded as known drift (#791). By hand: " +
    "the rest of Orders v2's grammar (lib/emulator/prefer.ts), the 200 " +
    "wallet create's minimal answer (`payment_source.paypal` and nothing " +
    "of the order), and a replay answering the shape the replay asks for " +
    "in both directions.",
  ORDERS_CREATE_RUN_838,
);

const ORDERS_CAPTURE_RUN_847 = preferRun847(
  "Measured by hand: a capture after `confirm-payment-source` named a card " +
    "answers, with no Prefer, the order's id, status, payment source, " +
    "links and units cut to reference_id and payments, and with " +
    "return=representation `intent`, the times and each unit's amount and " +
    "payee besides; a value Orders v2 refuses is 400 before the capture. " +
    "Not compared, because the emulator serves no confirm-payment-source.",
  ORDERS_CAPTURE_RUN_838,
);

const ORDER_AUTHORIZE_RUN_847 = preferRun847(
  "Measured by hand: an authorize after `confirm-payment-source` named a " +
    "card answers, with no Prefer, the order's id, status, payment source, " +
    "links and units cut to reference_id and payments, and " +
    "RETURN=REPRESENTATION is refused 400 as on the create. Not compared, " +
    "because the emulator serves no confirm-payment-source.",
  ORDER_AUTHORIZE_RUN_691,
);

const REFUND_RUN_847 = preferRun847(
  "A part of a card capture refunded with no Prefer answers 201 with id, " +
    "status and links alone, exact, and the rest refunded asking for the " +
    "representation compared as before. By hand: RETURN=REPRESENTATION is " +
    "read in any case, and a list naming it, return=bogus or spaces around " +
    "`=` answer minimal and are never refused.",
  REFUND_RUN_912,
);

const AUTHORIZATION_CAPTURE_RUN_847 = preferRun847(
  "A whole capture with no Prefer answers 201 with id, status and links " +
    "(self, refund, up) alone, exact; the captures in parts ask for the " +
    "representation. By hand: an empty header is the default, either " +
    "return is read in any case, and a list, return=bogus or spaces " +
    "around `=` are refused 400 INVALID_REQUEST `prefer` " +
    "INVALID_PARAMETER_VALUE with an encType link.",
  AUTHORIZATION_CAPTURE_RUN_848,
);

const AUTHORIZATION_VOID_RUN_847 = preferRun847(
  "A void asking for the representation answers 200 with the VOIDED " +
    "authorization and its self link alone, exact but for the seller " +
    "protection recorded as known drift (#791). By hand: " +
    "RETURN=REPRESENTATION is read in any case, and a list naming it or " +
    "return=bogus answer 204 and are never refused.",
  AUTHORIZATION_VOID_RUN_691,
);

/**
 * The credentialed Orders v2 run for #916 and #917, on 2026-10-29, executed
 * on that branch and cited at f469b65, the integration/next-20 commit it was
 * cut from, for the reason ORDERS_RUN_624 gives. A probe by hand the same
 * day, on three 10.00 card authorizations, measured the same links on the
 * order's read too (recorded on the pull request that closed both issues).
 */
const AUTHORIZATION_LINKS_RUN_916 = {
  commit: "f469b65",
  date: "2026-10-29",
  run:
    "credentialed Orders v2 run for #916 and #917 (executed on that " +
    "branch and cited at f469b65, the integration/next-20 commit it was " +
    "cut from): every authorization step green, the three new reads " +
    "among them",
} as const;

/** A row's comparison under #916's run: what it adds, then what stood. */
function authorizationLinksRun916(
  adds: string,
  before: SandboxComparison,
): SandboxComparison {
  return {
    kind: "compared",
    commit: AUTHORIZATION_LINKS_RUN_916.commit,
    date: AUTHORIZATION_LINKS_RUN_916.date,
    what: `${AUTHORIZATION_LINKS_RUN_916.run}. ${adds} Before it, ${before.what}`,
  };
}

const AUTHORIZATION_CAPTURE_RUN_916 = authorizationLinksRun916(
  "The whole capture's `up` link names the authorization on both " +
    "surfaces, which the step asserts because the drift diff reads a " +
    "link's rel and method, not its href.",
  AUTHORIZATION_CAPTURE_RUN_847,
);

const CAPTURE_READ_RUN_916 = authorizationLinksRun916(
  "An authorization's capture read on its own links `up` to the " +
    "authorization and names it in `related_ids` beside the order, on " +
    "both surfaces; sandbox adds `disbursement_mode`, recorded as known " +
    "drift (#1310).",
  MONEY_PATH_RUN_693,
);

const AUTHORIZATION_READ_RUN_916 = authorizationLinksRun916(
  "A CAPTURED and a VOIDED authorization read 200 with their `capture` " +
    "and `void` links on both surfaces; sandbox also offers " +
    "`reauthorize`, and its voided read carries `payee` and " +
    "`processor_response` but no `network_transaction_reference`: known " +
    "drift (#791).",
  AUTHORIZATION_READ_RUN_848,
);

const SUBSCRIPTION_CREATE_RUN_847 = preferRun847(
  "A create with no Prefer answers 201 with id, status, create_time and " +
    "links alone, exact, as #218 B.1 first saw. By hand: " +
    "RETURN=REPRESENTATION is read in any case, and a list naming it, " +
    "return=bogus or spaces around `=` answer minimal and are never refused.",
  CONTRACT_RUN_FIVE,
);

const PLAN_LIST_RUN_847 = preferRun847(
  "The list with no Prefer answers this run's plan with id, product_id, " +
    "name, description, status, usage_type, create_time and links alone, " +
    "exact. By hand: the same grammar as the subscription create.",
  CONTRACT_RUN_FIVE,
);

const PLAN_CREATE_RUN_847 = preferRun847(
  "Measured by hand, not by a step: a create with no Prefer answers the " +
    "plan's id, product_id, name, description, status, usage_type, " +
    "create_time and links alone, and a list naming the representation " +
    "answers the same.",
  CONTRACT_RUN_FIVE,
);

const PRODUCT_CREATE_RUN_847 = preferRun847(
  "Measured by hand, not by a step: a create with no Prefer answers id, " +
    "name, description when the create sent one, create_time and links; " +
    "RETURN=REPRESENTATION is read in any case and a list naming it " +
    "answers minimal. The emulator answers an empty description for a " +
    "create that sent none (#970).",
  CONTRACT_RUN_FIVE,
);

/** Nothing recorded, and no reason recorded either. */
const UNVERIFIED: SandboxUnverified = { kind: "not-verified", why: null };

/**
 * The tracker patch route: two successful patches in #624's contract run,
 * and the body layer probed by hand for #433 the same day, at 3e2daec, on
 * three orders captured with a card. Three of the answers that probe
 * compares moved in PR #436 as a consequence of the order patch's
 * `handlerOwned` entry rather than from a measurement
 * (scripts/vendor-openapi.mjs), and the probe is what measured them.
 */
const TRACKER_PATCH_RUN_624: SandboxComparison = {
  kind: "compared",
  commit: ORDERS_RUN_624.commit,
  date: ORDERS_RUN_624.date,
  what:
    `${ORDERS_RUN_624.run}. A \`replace\` of \`/notify_payer\` and a ` +
    "cancel (`/status` to CANCELLED), both 204 and exact on both surfaces. " +
    "The body layer was measured by hand for #433 (3e2daec, three runs): an " +
    "empty patch array is 400 INVALID_REQUEST `/op` " +
    "MISSING_REQUIRED_PARAMETER, so the refusal stays and names `/op` where " +
    "it named `/`; a cancelled tracker answers 422 " +
    "CANNOT_PATCH_CANCELLED_TRACKER ahead of that refusal, as here; a " +
    "`replace` carrying `from: 42` is 204 and applied, and a member that is " +
    "not an object is `400 /0 MALFORMED_REQUEST_JSON`, both as the emulator " +
    "answers; and a `path` that is not a string is 500 " +
    "INTERNAL_SERVICE_ERROR, which is a recorded difference. The third probe " +
    "run also found three refusals named differently from sandbox, measured " +
    "for #623 on a captured card order carrying one tracker: a `path` " +
    'outside the three ("/carrier") is 422 UNPROCESSABLE_ENTITY `path` ' +
    "NOT_PATCHABLE, and a status other than CANCELLED is 400 " +
    "INVALID_REQUEST `/status` INVALID_PARAMETER_VALUE, both now as the " +
    "emulator answers; a member with no `op` is 500 INTERNAL_SERVICE_ERROR " +
    "with no details, which is a recorded difference. A credentialed " +
    "contract run on 2026-10-02 (#623, PR #726, executed at 0dfb3a1, after " +
    "that branch had merged integration/batch-9; the PR's one later commit " +
    "changed only this note) repeats the first two " +
    "as steps: both answer as above on both surfaces, and sandbox's " +
    'NOT_PATCHABLE detail also echoes `value: "/carrier"`, as the ' +
    "emulator now does (#819). A member with no " +
    "`path` was measured by hand for #717 on 2026-10-02, on captured card " +
    "orders carrying one tracker (four runs; the blank path and the " +
    "precedence cases three): an absent, empty, `null` or blank `path` is " +
    "422 UNPROCESSABLE_ENTITY `path` PATCH_PATH_REQUIRED, the blank one " +
    "also echoing its `path` as `value`, as the emulator now does (#819), one detail per " +
    "member beside any NOT_PATCHABLE one in the order sent, answered ahead " +
    "of the `/status` 400 and behind the operation's refusal, with nothing " +
    "applied, all now as the emulator answers; a member with neither " +
    "`path` nor `value` is 500 INTERNAL_SERVICE_ERROR with no details, " +
    "which is a recorded difference. The same probe compared the " +
    "operation and the value (three runs), and three answers differ, " +
    'which #780 tracks: `[{"op":"copy","value":true}]` is 422 ' +
    "UNPROCESSABLE_ENTITY `/op` UNSUPPORTED_PATCH_PARAMETER_VALUE at " +
    "sandbox and 400 INVALID_REQUEST `/0/op` INVALID_PARAMETER_VALUE here; " +
    "a `remove` passes sandbox's operation check and reaches the path " +
    "checks (500 INTERNAL_SERVICE_ERROR on `/notify_payer`, 422 " +
    "NOT_PATCHABLE on `/carrier`, 422 PATCH_PATH_REQUIRED with no `path`), " +
    "where the emulator refuses it 400 `/0/op`; and a `replace` of " +
    "`/notify_payer` with no `value` is 500 INTERNAL_SERVICE_ERROR with no " +
    "details at sandbox, where the emulator answers 204 and stores `false`. " +
    "Nothing else about this operation has been compared",
};

/**
 * Measured by hand against sandbox while the route was written, on the base
 * it was written on: the emulator served nothing there, so the run compared
 * sandbox's answers with what the handler was then built to answer. A fourth
 * and a fifth round, in PR #699's review, measured the bodies the first
 * three left out, and a sixth (#706) the account-details path.
 */
const ELIGIBILITY_PROBE: SandboxComparison = {
  kind: "compared",
  commit: "0ac8d11",
  date: "2026-10-01",
  what:
    "measured credentialed by hand (#619, three probe rounds, 44 requests) " +
    "while lib/emulator/handlers/payments.ts was written on 0ac8d11, where " +
    "this route was not yet served: the answer's shape (eligibility by " +
    "presence, PayPal with can_be_vaulted, supplementary_data with the " +
    "buyer's country), the INCLUDE and EXCLUDE constraint, and the envelope, " +
    "field and issue of the refusals the handler answers. A fourth round " +
    "(PR #699's review, 27 requests) measured a structure, a null, a number " +
    "and a boolean in each scalar member of customer and amount, the " +
    "currency's 422, and bodies that break two layers at once, which is " +
    "where the order between the layers comes from. A fifth round (PR " +
    "#699's second review, 50 requests) measured null in every member the " +
    "handler reads, which sandbox reads as absent, an unknown constraint " +
    "value beside each other layer's refusal, which it answers last, a " +
    "null or scalar body, which PayPal Emulator's route reads as {} (#707), and " +
    "include_account_details: true, which changes the answer and the " +
    "refusals. A sixth round (#706, 95 requests) measured that path: its " +
    "answer with and without a country and beside each constraint, every " +
    "field rule with its full path, location and description, the order " +
    "between its layers, its payment_sources cap (100 on both paths, found " +
    "by bisection, where the document says 75: #758), C2, and repeated " +
    "bodies, whose detail order changes between requests on both paths. " +
    "Every body it measured answered eligible_in_paypal_network and " +
    "recommended false, and none named a buyer's email or phone. Each " +
    "refusal is pinned in tests/unit/emulator-find-eligible-methods.test.ts. " +
    "Not compared: the `links` decoration on the structure layer's " +
    "MALFORMED_REQUEST_JSON and the constraint's INVALID_PARAMETER_VALUE " +
    "refusals, the email, phone and channel rules, which well-formed " +
    "currency codes sandbox supports (#703), and the three structural " +
    "refusals under payment_source_constraint that no round sent (the " +
    "constraint that is not an object, payment_sources that is not an array, " +
    "and a constraint_type or payment source that is an object or array), " +
    "which follow the measured MALFORMED_REQUEST_JSON answers and are marked " +
    '"Not measured" in the handler',
};

// ─── The contract scenarios, by the name they carry ──────────────────────────
//
// The guard holds these against CONTRACT_SCENARIOS, so a scenario renamed in
// tests/contract/support/scenarios.ts fails here rather than quietly leaving
// every row that cites it pointing at nothing.

const OAUTH = "OAuth 2.0 token exchange";
const ORDERS = "Orders v2";
const BILLING = "Catalog products, billing plans and subscriptions";
const WEBHOOKS = "Webhooks v1";
const INVOICING = "Invoicing v2";

// ─── The reasons a route is ungated, named once per family ───────────────────

const OAUTH_UNGATED: UngatedValidation = {
  validation: "handwritten",
  why:
    "form-encoded, and PayPal publishes no OpenAPI document for it: the " +
    "handler requires Basic credentials and a grant_type of " +
    "client_credentials or authorization_code itself, and checks a code " +
    "exchange's code, redirect_uri and code_verifier",
};

const USER_INFO_UNGATED: UngatedValidation = {
  validation: "handwritten",
  why:
    "a GET with no body, and the Identity v1 slice is not vendored: the " +
    "handler requires a Log in with PayPal login token itself",
};

const APPROVE_UNGATED: UngatedValidation = {
  validation: "none",
  why:
    "PayPal Emulator's own buyer-approval leg stands in for paypal.com, so there is " +
    "no PayPal contract to validate against",
};

const CERTS_UNGATED: UngatedValidation = {
  validation: "none",
  why:
    "PayPal Emulator serves the verification certificate as PEM; Webhooks Management " +
    "publishes no such operation",
};

const DISPUTES_READ_UNGATED: UngatedValidation = {
  validation: "none",
  why:
    "Disputes v1 is vendored with its gate deliberately off, because sandbox " +
    "answers a schema violation VALIDATION_ERROR rather than the " +
    "INVALID_REQUEST the gated families answer. A read carries no body to " +
    "validate",
};

const DISPUTES_ACTION_UNGATED: UngatedValidation = {
  validation: "handwritten",
  why:
    "Disputes v1 is vendored with its gate deliberately off, because sandbox " +
    "answers a schema violation VALIDATION_ERROR rather than the " +
    "INVALID_REQUEST the gated families answer, so " +
    "lib/emulator/handlers/disputes.ts owns every refusal",
};

const PAYOUTS_ACTION_UNGATED: UngatedValidation = {
  validation: "handwritten",
  why:
    "Payouts v1 is vendored with its gate deliberately off, because sandbox " +
    "answers a payout schema violation VALIDATION_ERROR with prose issue " +
    "strings, so lib/emulator/handlers/payouts.ts owns every refusal",
};

const PAYOUTS_READ_UNGATED: UngatedValidation = {
  validation: "none",
  why:
    "Payouts v1 is vendored with its gate deliberately off, because sandbox " +
    "answers a payout schema violation VALIDATION_ERROR with prose issue " +
    "strings. A read carries no body to validate",
};

const ELIGIBILITY_UNGATED: UngatedValidation = {
  validation: "handwritten",
  why:
    "vendored with its own gate off inside the gated Payments v2 slice, " +
    "because sandbox answers this operation's field rules VALIDATION_ERROR " +
    "with dotted field paths and its structural ones INVALID_REQUEST " +
    "MALFORMED_REQUEST_JSON, so lib/emulator/handlers/payments.ts owns every " +
    "refusal",
};

// ─── The differences that are decisions, named once where a family shares one ─
//
// Sourced from the fidelity limits and the sandbox column already published on
// /docs/emulator, so the two pages cannot disagree.

const ORDERS_ONE_UNIT =
  "Exactly one purchase unit per order. A create that sends two to ten, " +
  "which sandbox accepts, is refused 422 PAYPAL_EMULATOR_SINGLE_PURCHASE_UNIT " +
  "at /purchase_units/1 rather than answered 201 for the first unit alone " +
  "(#861). PayPal's hosted buyer experience is out of reach offline.";

const ORDERS_FREE_TEXT_STRUCTURE =
  "An array or object in a purchase unit's description, soft_descriptor or " +
  "item name is refused 400 MALFORMED_REQUEST_JSON at that field, as every " +
  "other string field in the order is at sandbox. Sandbox reads those " +
  "three without refusing them, loses the purchase unit's members after " +
  "the structure, and answers what is then missing (/purchase_units/0/" +
  "amount MISSING_REQUIRED_PARAMETER, measured for #662), which names a " +
  "field the request did send.";

const ORDERS_ACCOUNT_CURRENCIES =
  "The currencies an order takes are the contract app's sandbox account's, " +
  "measured on 2026-10-02 (#763): every code PayPal's currency codes page " +
  "lists but CNY. Every other code PayPal knows answers 422 " +
  "CURRENCY_NOT_SUPPORTED, as INR, ZAR, AED, KRW, DEM and CNY did there, " +
  "while PayPal decides that set per merchant account and the emulator has " +
  "one merchant. An amount.currency_code of three blanks is refused 400 " +
  "INVALID_PARAMETER_SYNTAX, where sandbox answers 500 " +
  "INTERNAL_SERVICE_ERROR with no details: a 500 tells a client to retry a " +
  "request that can never succeed.";

const ORDERS_PART_CURRENCIES =
  "A currency code on a breakdown part, an item's unit_amount or an item's " +
  "tax meets the 400 syntax rule and the one-currency rule, not the rules " +
  "#763 measured on a unit's own amount. Beside a unit amount in USD, us1 " +
  "is refused 400 INVALID_PARAMETER_SYNTAX at that field, and XYZ or INR " +
  "422 MULTI_CURRENCY_ORDER at that field. Sandbox's answer to each is not " +
  "measured (#1005); the Orders v2 contract steps send all nine, so the " +
  "next credentialed run measures them.";

const ORDERS_PATCH_CURRENCIES =
  "A patched amount meets create's currency rules: 422 " +
  "INVALID_CURRENCY_CODE for a code PayPal does not know (us1 and XYZ), 422 " +
  "CURRENCY_NOT_SUPPORTED for one the contract app's account does not " +
  "take (INR), and 400 INVALID_PARAMETER_SYNTAX for three blanks. Sandbox's " +
  "answer to each on PATCH is not measured (#1005); the Orders v2 contract " +
  "steps send us1, XYZ and INR, so the next credentialed run measures them.";

export const PAYPAL_EMULATOR_APPROVAL =
  "Buyer approval is PayPal Emulator's own checkout, not paypal.com: approve, cancel, " +
  "the return and cancel redirects and the supported 3D Secure outcomes are " +
  "simulated, and a sandbox personal account's wallet is not. A subscription's " +
  "cancel redirect carries the same subscription_id, ba_token and token query " +
  "as its approve redirect, which is not measured against sandbox.";

const NO_CREDENTIAL_CHECK =
  "Any non-empty client id and secret mint a client_credentials token: " +
  "PayPal validates the pair, the app's permissions, its scopes and the " +
  "account's eligibility. An authorization_code exchange checks the pair " +
  "against the mock login clients registered in PAYPAL_EMULATOR_LOGIN_CLIENTS.";

const LOGIN_TOKEN_SHAPE =
  "The code exchange answers expires_in as the number 28800; PayPal's " +
  "integration guide prints it as a quoted string, which is not verified. " +
  "Its refresh_token is shape only: the refresh grant is not served.";

const SYNTHETIC_IDENTITIES =
  "Answers for synthetic identities chosen on PayPal Emulator's consent page, " +
  "never a PayPal account. Both user_id and sub carry the same stable id; " +
  "which of them sandbox returns is not verified (#1172).";

export const BALANCES_DERIVED =
  "Derived from the payments PayPal Emulator holds, and withheld_balance is always " +
  "zero because no account reserve is invented. The transaction search " +
  "behind it is not served at all.";

const DISPUTE_EVIDENCE_BYTES =
  "Evidence keeps file metadata for validation and lifecycle behavior; the " +
  "uploaded bytes are not retained.";

const DISPUTE_ADJUDICATE =
  "Sandbox-only at PayPal too: settling a dispute either way is a test " +
  "affordance rather than a merchant operation.";

const INVOICE_QR_LOCAL =
  "The QR code points at local API links: PayPal Emulator hosts neither PayPal's " +
  "invoice detail page nor its payer checkout.";

const PAYOUT_NO_MOVEMENT =
  "No recipient accounts, no eligibility check, no provider processing time, " +
  "and no money movement.";

const PAYOUT_CREATE_WITHHOLDS =
  "The create answers the batch header and a link, withholding the items and " +
  "time_completed a re-read carries, because an integration that expected " +
  "them offline would break against sandbox.";

const VAULT_NO_INSTRUMENTS =
  "No real instruments, no PayPal risk decision and no account consent: the " +
  "3D Secure outcomes are simulated.";

const SUBSCRIPTION_CLOCK =
  "No PayPal billing clock, funding source or account restriction: renewals, " +
  "trials and failed payments are PayPal Emulator's time-travel simulations.";

export const SUBSCRIPTION_APPROVAL =
  "A create answers APPROVAL_PENDING with an approve link, and only PayPal Emulator's " +
  "own approval page can move it to ACTIVE offline.";

const WEBHOOK_VERIFY_REAL =
  "Verification recomputes the signature rather than answering SUCCESS: the " +
  "certificate scheme and the offline HMAC scheme poll mode and replayed " +
  "samples carry are both checked.";

const WEBHOOK_NO_DELIVERY =
  "A registered endpoint is stored, not delivered to: offline events go to " +
  "PAYPAL_EMULATOR_FORWARD_URL, and PayPal's own delivery, retry and event history " +
  "need the sandbox target.";

const WEBHOOK_PATCH_FAULTS_NOT_COPIED =
  "A webhook patch that sandbox answers with a fault gets an answer a " +
  "client can act on instead: " +
  "removing /url or /event_types is 400 INVALID_PATCH_OPERATION where " +
  "sandbox answers 500 INTERNAL_SERVICE_ERROR, an event type list holding " +
  "null is 400 INVALID_WEBHOOK_PATCH_REQUEST where sandbox answers a " +
  "plain-text 500, a javascript: url is 400 VALIDATION_ERROR where " +
  "sandbox's gateway answers 406 with an empty body, and an /id replace " +
  "beside a real change is a 200 where sandbox stores the change and then " +
  "answers 404 INVALID_RESOURCE_ID (#692, measured; #760 records each). A " +
  "move off /url or /event_types is refused the same way as removing it, " +
  "inferred from RFC 6902's remove-then-add rather than measured.";

const WEBHOOK_PATCH_HTTP_LOCALHOST =
  "A webhook patch accepts an http:// url, as the create does for " +
  "localhost work, where sandbox answers 400 VALIDATION_ERROR url " +
  '"Not a valid webhook URL" (#692, measured; #760 records it).';

const WEBHOOK_PATCH_ANY_EVENT_NAME =
  "A webhook patch stores any event name that is not blank, such as " +
  "NOT.A.REAL.EVENT, where sandbox answers 400 VALIDATION_ERROR " +
  'event_types[0].name "Not a valid event name" (#692, measured; #760 ' +
  "records it). Which list sandbox checks a name against has not been " +
  "measured, and refusing on a guessed one would refuse real PayPal " +
  "names: #1146 measures it and decides the refusal.";

const ORDER_COMPLETED_EVERY_CAPTURE =
  "Every order capture that completes sends CHECKOUT.ORDER.COMPLETED after " +
  "PAYMENT.CAPTURE.COMPLETED, where PayPal documents the event for " +
  "marketplaces and platforms only: the emulator models no platform or " +
  "partner context to tell one order from another. Its payload shape is " +
  "not verified against sandbox, which publishes no sample, and an " +
  "authorization's capture does not send it (#1267).";

const WEBHOOK_CREATE_HTTP_LOCALHOST =
  "A webhook create accepts an http:// url for localhost work. Sandbox's " +
  "create answer for one has not been measured; it is inferred to be a " +
  "refusal from the patch, which sandbox answers 400 VALIDATION_ERROR url " +
  '"Not a valid webhook URL" (#692, measured; #760 records it).';

const WEBHOOK_CREATE_ANY_EVENT_NAME =
  "A webhook create checks no event name: it stores any it is given, such " +
  "as NOT.A.REAL.EVENT or a name of only spaces, drops an entry whose name " +
  "is empty or missing, and subscribes to every event (*) when none is " +
  "left. Sandbox's create answer for an unknown name has not been " +
  "measured; it is inferred to be a refusal from the patch, which sandbox " +
  'answers 400 VALIDATION_ERROR event_types[0].name "Not a valid event ' +
  'name" (#692, measured; #760 records it). #1146 measures the create and ' +
  "decides the refusal.";

const WEBHOOK_FORGED_TEST_UNKNOWN =
  "A tampered body or invalid signature Test Lab fault test answers 404 " +
  "though PayPal Emulator holds it: PayPal Emulator built it to fail verification and never " +
  "applied it, so PayPal would hold no record of it (#359).";

const WEBHOOK_RESEND_FORWARD_POLICY =
  "A delivery PayPal Emulator's forward policy refuses, such as one whose signature " +
  "failed, is refused 403 PAYPAL_EMULATOR_FORWARD_BLOCKED, a name PayPal does not " +
  "define: a resend signs the stored body again, validly, so it refuses " +
  "what Retry forward refuses (#359).";

const TRACKING_ONE_SHIPMENT =
  "Orders v2 tracking only: the standalone /v1/shipping/trackers batch API is " +
  "not served.";

const TRACKER_PATH_TYPE_REFUSED =
  "A tracker patch whose path is not a string is refused 422 path " +
  "NOT_PATCHABLE, the answer sandbox gives an unpatchable string path " +
  "(#623), where sandbox answers 500 INTERNAL_SERVICE_ERROR (#433): a 500 " +
  "tells a client to retry a request that can never succeed.";

const TRACKER_OP_MISSING_REFUSED =
  "A tracker patch member with no op is refused 400 INVALID_REQUEST /0/op " +
  "MISSING_REQUIRED_PARAMETER by the vendored gate, where sandbox answers " +
  "500 INTERNAL_SERVICE_ERROR with no details (#623): the patch document " +
  "requires op, and a 500 is a server fault rather than a contract.";

const TRACKER_PATH_AND_VALUE_MISSING_REFUSED =
  "A tracker patch member with neither path nor value is refused 422 path " +
  "PATCH_PATH_REQUIRED, the answer sandbox gives a member with no path " +
  "(#717), where sandbox answers 500 INTERNAL_SERVICE_ERROR with no " +
  "details: a 500 tells a client to retry a request that can never succeed.";

const INVOICE_NO_HOSTED_PAGE =
  "No reminders, no search, no templates and no accounting synchronization, " +
  "and no PayPal-hosted invoice page for a payer to open.";

const TRACKING_CAPTURE_ID_WIDER =
  "A tracker accepts the emulator's own readable capture ids, which sandbox " +
  'refuses: capture_id "CAP-PAYPAL-EMULATOR-1" is INVALID_REQUEST /capture_id ' +
  "INVALID_PARAMETER_SYNTAX there, and the vendored slice drops that width " +
  "and pattern deliberately so tracking stays reachable offline.";

const AUTHORIZATION_CAPTURE_LIMITS =
  "The 115% overage limit is the default for every authorization: a " +
  "per-account limit, the PSD2 regions where no overage is allowed, and " +
  "the per-account cap on how many captures one authorization takes " +
  "(MAX_CAPTURE_COUNT_EXCEEDED) are PayPal account settings the emulator " +
  "does not have.";

const AUTHORIZATION_CAPTURES_IN_MEMORY =
  "An authorization's captures are held in memory beside the order: a " +
  "restart forgets them, and the order then reads as one capture of its " +
  "whole amount. PayPal Emulator's own payment row keeps the order's amount, not " +
  "what was captured (#918).";

const PLAN_PROVIDER_FIELDS =
  "Provider-generated optional fields and PayPal account permissions are not " +
  "reproduced.";

const PLAN_LIST_PRODUCT_FILTER =
  "The product_id filter is served from the stored plans, and sandbox was " +
  "measured answering the same filtered query in run five (#314): both " +
  "consecutive runs returned this run's plan and no other product's. " +
  "Of the operation's other query parameters, none is served: plan_ids and " +
  "page are ignored, total_pages is always 1, and the totals are emitted " +
  "whatever total_required says. A plan stored without a product id matches " +
  "no filter, because the response carries no product_id for it either; only " +
  "a row predating the column is in that state, since the seeded sample " +
  "plans all bill for the seeded sample product (#390), so a fresh offline " +
  "PayPal Emulator answers the filter for that product with its whole sample catalog.";

const PREFER_WALLET_MINIMAL =
  "With no Prefer, a capture or authorize keeps payer and each unit's " +
  "shipping beside its payments, from PayPal's documented capture example " +
  "rather than a measurement: sandbox captures only a card without a buyer, " +
  "and a card order carries neither (#847).";

const VOID_REPLAY_REPRESENTATION =
  "An idempotent replay of the void asking for return=representation " +
  "answers 200 with the VOIDED authorization read at replay time, as a " +
  "first void asking for it does, and 204 when that read fails; sandbox's " +
  "answer to a replayed void is not measured (#847).";

const PREFER_REFUSED_BEFORE_REPLAY =
  "A Prefer value this operation refuses is refused on an idempotent " +
  "replay too, before the cached answer is looked up and without caching " +
  "the refusal; whether sandbox checks the header before its replay is not " +
  "measured (#847).";

const ELIGIBILITY_PAYPAL_ONLY =
  "PayPal is the only eligible method offline: Venmo, Pay Later, PayPal " +
  "Credit, cards, Apple Pay and Google Pay depend on a buyer, a device or a " +
  "merchant configuration the emulator does not have, so they are absent.";

const ELIGIBILITY_NO_BUYER_COUNTRY =
  "supplementary_data.buyer_country_code echoes customer.country_code and is " +
  "absent when the body names none, where sandbox works the country out " +
  "from the request.";

const ELIGIBILITY_NO_ACCOUNT_DETAILS =
  "A buyer sandbox may recognize by email or phone is never recognized " +
  "offline: with include_account_details: true, eligible_in_paypal_network " +
  "and recommended are always false, as there is no buyer account to " +
  "recognize. include_vault_tokens is accepted and adds nothing: there is " +
  "no vaulted token to return.";

const ELIGIBILITY_NULL_UNIT =
  "A purchase unit that is null is refused 400 purchase_units " +
  "MALFORMED_REQUEST_JSON, as one that is not an object is, where sandbox " +
  "answers 500 INTERNAL_SERVICE_ERROR: a 500 tells a client to retry a " +
  "request that can never succeed.";

const ELIGIBILITY_SUPPORTED_CURRENCY =
  "A well-formed currency code PayPal does not support (`XYZ`) answers 200, " +
  "where sandbox answers 422 INVALID_CURRENCY_CODE: this handler does not " +
  "check the code against the ISO-4217 list Orders v2 create checks it " +
  "against (#703).";

// ─── The rows ────────────────────────────────────────────────────────────────

/** `POST /v2/checkout/orders/{id}/capture` split into method and segments. */
function row(source: MatrixSource): MatrixRow {
  const [method, path] = source.operation.split(" ");
  if (method === undefined || path === undefined) {
    throw new Error(`Matrix row is not "METHOD /path": ${source.operation}`);
  }
  const segments = path.split("/").filter(Boolean);
  return {
    ...source,
    method,
    segments,
    family: familyOf(path),
    servedOffline: true,
    validation: validationOf(method, segments, source.ungated),
    differences: [
      ...source.differences,
      ...replayDifferences(method, segments),
    ],
  };
}

/**
 * The vendored slices decide this, not the row: a row that claims to be
 * ungated while `findOperation` resolves it is a row whose reason is a lie,
 * and the guard says so instead of the page repeating it.
 */
function validationOf(
  method: string,
  segments: readonly string[],
  ungated: UngatedValidation | null,
): ValidationSource {
  if (findOperation(method, [...segments]) !== null) return "vendored-openapi";
  return ungated?.validation ?? "none";
}

/**
 * What the replay table already knows about this operation, as a difference.
 * Only the approximated facets: a row PayPal documents end to end is not a
 * difference from PayPal at all.
 */
function replayDifferences(
  method: string,
  segments: readonly string[],
): string[] {
  if (method !== "POST" && method !== "PATCH") return [];
  const rule = replayRuleFor(method, segments);
  if (rule === DEFAULT_REPLAY_RULE) return [];
  const approximated = [
    rule.replayStatus.basis === "approximation" ? "status" : null,
    rule.rendering.basis === "approximation" ? "body" : null,
    rule.retentionMs.basis === "approximation" ? "window" : null,
  ].filter((facet): facet is string => facet !== null);
  if (approximated.length === 0) return [];
  return [
    `A PayPal-Request-Id replay answers a ${list(approximated)} PayPal ` +
      `does not document, so that much of it is PayPal Emulator's approximation ` +
      `(lib/emulator/idempotent-replay.ts).`,
  ];
}

/** `status`, `status and body`, `status, body and window`. */
function list(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The API families the matrix groups by, in the order the page renders them,
 * named as /docs/emulator's coverage table already names them so the two
 * pages cannot disagree about what an API is called.
 */
export const MATRIX_FAMILIES = [
  "OAuth 2.0 token exchange",
  "Identity v1",
  "Orders v2",
  "Payments v2",
  "Subscriptions v1",
  "Catalog Products v1",
  "Customer Disputes v1",
  "Invoicing v2",
  "Payouts v1",
  "Payment Method Tokens v3",
  "Webhooks v1",
  "Transaction Search v1",
  "PayPal Emulator's own routes",
] as const;

export type MatrixFamily = (typeof MATRIX_FAMILIES)[number];

/**
 * Which family a path belongs to, by prefix. ORDER MATTERS, twice:
 * `/v1/notifications/webhooks` has to be tried before the certificate route
 * under the same parent, and `/v1/payments/payouts` covers `payouts-item`
 * only because a string prefix does.
 */
const FAMILIES: ReadonlyArray<{ prefix: string; name: MatrixFamily }> = [
  { prefix: "/v1/oauth2/token", name: "OAuth 2.0 token exchange" },
  { prefix: "/v1/identity", name: "Identity v1" },
  { prefix: "/v2/checkout/orders", name: "Orders v2" },
  { prefix: "/v2/payments", name: "Payments v2" },
  { prefix: "/v1/billing", name: "Subscriptions v1" },
  { prefix: "/v1/catalogs/products", name: "Catalog Products v1" },
  { prefix: "/v1/customer/disputes", name: "Customer Disputes v1" },
  { prefix: "/v2/invoicing", name: "Invoicing v2" },
  { prefix: "/v1/payments/payouts", name: "Payouts v1" },
  { prefix: "/v3/vault", name: "Payment Method Tokens v3" },
  { prefix: "/v1/notifications/webhooks", name: "Webhooks v1" },
  { prefix: "/v1/notifications/verify-webhook-signature", name: "Webhooks v1" },
  { prefix: "/v1/reporting/balances", name: "Transaction Search v1" },
  { prefix: "/v1/notifications/certs", name: "PayPal Emulator's own routes" },
  { prefix: "/approve", name: "PayPal Emulator's own routes" },
];

function familyOf(path: string): MatrixFamily {
  const match = FAMILIES.find((family) => path.startsWith(family.prefix));
  if (match === undefined) {
    throw new Error(`Matrix row belongs to no PayPal API family: ${path}`);
  }
  return match.name;
}

/**
 * One row per operation lib/emulator/handlers/router.ts serves, in the order
 * it dispatches them, which is the order
 * tests/support/hand-maintained-routes.ts lists them in.
 */
export const COMPATIBILITY_MATRIX: readonly MatrixRow[] = [
  // ── Orders v2 ──────────────────────────────────────────────────────────
  row({
    operation: "POST /v2/checkout/orders",
    ungated: null,
    differences: [
      ORDERS_ONE_UNIT,
      ORDERS_FREE_TEXT_STRUCTURE,
      ORDERS_ACCOUNT_CURRENCIES,
      ORDERS_PART_CURRENCIES,
      PREFER_REFUSED_BEFORE_REPLAY,
      ORDER_COMPLETED_EVERY_CAPTURE,
    ],
    scenarios: [ORDERS],
    driftFields: ["keyPaths"],
    sandbox: ORDERS_CREATE_RUN_847,
  }),
  row({
    operation: "GET /v2/checkout/orders/{id}",
    ungated: null,
    differences: [ORDERS_ONE_UNIT],
    scenarios: [OAUTH, ORDERS],
    driftFields: ["keyPaths"],
    sandbox: ORDERS_CREATE_RUN_838,
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/capture",
    ungated: null,
    differences: [
      PAYPAL_EMULATOR_APPROVAL,
      PREFER_WALLET_MINIMAL,
      PREFER_REFUSED_BEFORE_REPLAY,
      ORDER_COMPLETED_EVERY_CAPTURE,
    ],
    scenarios: [ORDERS],
    driftFields: [],
    sandbox: ORDERS_CAPTURE_RUN_847,
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/authorize",
    ungated: null,
    differences: [
      PAYPAL_EMULATOR_APPROVAL,
      PREFER_WALLET_MINIMAL,
      PREFER_REFUSED_BEFORE_REPLAY,
    ],
    scenarios: [ORDERS],
    driftFields: [],
    sandbox: ORDER_AUTHORIZE_RUN_847,
  }),
  row({
    operation: "PATCH /v2/checkout/orders/{id}",
    ungated: null,
    differences: [ORDERS_ONE_UNIT, ORDERS_PATCH_CURRENCIES],
    scenarios: [ORDERS],
    driftFields: ["error.details", "keyPaths"],
    sandbox: ORDERS_PATCH_RUN_612,
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/track",
    ungated: null,
    differences: [TRACKING_ONE_SHIPMENT, TRACKING_CAPTURE_ID_WIDER],
    scenarios: [ORDERS],
    driftFields: ["keyPaths"],
    sandbox: TRACK_RUN_693,
  }),
  row({
    operation: "PATCH /v2/checkout/orders/{id}/trackers/{tracker}",
    ungated: null,
    differences: [
      TRACKING_ONE_SHIPMENT,
      TRACKER_PATH_TYPE_REFUSED,
      TRACKER_OP_MISSING_REFUSED,
      TRACKER_PATH_AND_VALUE_MISSING_REFUSED,
    ],
    scenarios: [ORDERS],
    driftFields: [],
    sandbox: TRACKER_PATCH_RUN_624,
  }),

  // ── Payments v2 ────────────────────────────────────────────────────────
  row({
    operation: "POST /v2/payments/captures/{id}/refund",
    ungated: null,
    differences: [],
    scenarios: [ORDERS],
    driftFields: [],
    sandbox: REFUND_RUN_847,
  }),
  row({
    operation: "POST /v2/payments/authorizations/{id}/capture",
    ungated: null,
    differences: [
      AUTHORIZATION_CAPTURE_LIMITS,
      AUTHORIZATION_CAPTURES_IN_MEMORY,
      PREFER_REFUSED_BEFORE_REPLAY,
    ],
    scenarios: [ORDERS],
    driftFields: ["keyPaths"],
    sandbox: AUTHORIZATION_CAPTURE_RUN_916,
  }),
  row({
    operation: "POST /v2/payments/authorizations/{id}/void",
    ungated: null,
    differences: [VOID_REPLAY_REPRESENTATION],
    scenarios: [ORDERS],
    driftFields: ["keyPaths"],
    sandbox: AUTHORIZATION_VOID_RUN_847,
  }),
  row({
    operation: "GET /v2/payments/captures/{id}",
    ungated: null,
    differences: [],
    scenarios: [ORDERS],
    driftFields: ["keyPaths"],
    sandbox: CAPTURE_READ_RUN_916,
  }),
  row({
    operation: "GET /v2/payments/authorizations/{id}",
    ungated: null,
    differences: [],
    scenarios: [ORDERS],
    driftFields: ["keyPaths", "links"],
    sandbox: AUTHORIZATION_READ_RUN_916,
  }),
  row({
    operation: "GET /v2/payments/refunds/{id}",
    ungated: null,
    differences: [],
    scenarios: [ORDERS],
    driftFields: [],
    sandbox: MONEY_PATH_RUN_693,
  }),
  row({
    operation: "POST /v2/payments/find-eligible-methods",
    ungated: ELIGIBILITY_UNGATED,
    differences: [
      ELIGIBILITY_PAYPAL_ONLY,
      ELIGIBILITY_NO_BUYER_COUNTRY,
      ELIGIBILITY_NO_ACCOUNT_DETAILS,
      ELIGIBILITY_SUPPORTED_CURRENCY,
      ELIGIBILITY_NULL_UNIT,
    ],
    scenarios: [],
    driftFields: [],
    sandbox: ELIGIBILITY_PROBE,
  }),

  // ── Subscriptions v1 ───────────────────────────────────────────────────
  row({
    operation: "POST /v1/billing/subscriptions",
    ungated: null,
    differences: [SUBSCRIPTION_APPROVAL, SUBSCRIPTION_CLOCK],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: SUBSCRIPTION_CREATE_RUN_847,
  }),
  row({
    operation: "GET /v1/billing/subscriptions/{id}",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "PATCH /v1/billing/subscriptions/{id}",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: SUBSCRIPTION_PATCH_RUN_SIX,
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/suspend",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/cancel",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/activate",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/revise",
    ungated: null,
    differences: [SUBSCRIPTION_APPROVAL],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/capture",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [BILLING],
    driftFields: ["error.details", "keyPaths", "links"],
    sandbox: SUBSCRIPTION_CAPTURE_RUN_FIVE,
  }),
  row({
    operation: "GET /v1/billing/subscriptions/{id}/transactions",
    ungated: null,
    differences: [SUBSCRIPTION_CLOCK],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/billing/plans",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS, PLAN_LIST_PRODUCT_FILTER],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: PLAN_LIST_RUN_847,
  }),
  row({
    operation: "POST /v1/billing/plans",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: PLAN_CREATE_RUN_847,
  }),
  row({
    operation: "GET /v1/billing/plans/{id}",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "PATCH /v1/billing/plans/{id}",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: ["error.details", "links", "keyPaths"],
    sandbox: PLAN_PATCH_RUN_612,
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/activate",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/deactivate",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/update-pricing-schemes",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),

  // ── Catalog Products v1 ────────────────────────────────────────────────
  row({
    operation: "POST /v1/catalogs/products",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: PRODUCT_CREATE_RUN_847,
  }),
  row({
    operation: "GET /v1/catalogs/products",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/catalogs/products/{id}",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "PATCH /v1/catalogs/products/{id}",
    ungated: null,
    differences: [PLAN_PROVIDER_FIELDS],
    scenarios: [BILLING],
    driftFields: [],
    sandbox: PRODUCT_PATCH_RUN_612,
  }),

  // ── Webhooks v1 ────────────────────────────────────────────────────────
  row({
    operation: "POST /v1/notifications/webhooks",
    ungated: null,
    differences: [
      WEBHOOK_NO_DELIVERY,
      WEBHOOK_CREATE_HTTP_LOCALHOST,
      WEBHOOK_CREATE_ANY_EVENT_NAME,
    ],
    scenarios: [WEBHOOKS],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "GET /v1/notifications/webhooks",
    ungated: null,
    differences: [WEBHOOK_NO_DELIVERY],
    scenarios: [WEBHOOKS],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "GET /v1/notifications/webhooks/{id}",
    ungated: null,
    differences: [WEBHOOK_NO_DELIVERY],
    scenarios: [WEBHOOKS],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "PATCH /v1/notifications/webhooks/{id}",
    ungated: null,
    differences: [
      WEBHOOK_NO_DELIVERY,
      WEBHOOK_PATCH_FAULTS_NOT_COPIED,
      WEBHOOK_PATCH_HTTP_LOCALHOST,
      WEBHOOK_PATCH_ANY_EVENT_NAME,
    ],
    scenarios: [WEBHOOKS],
    driftFields: [],
    // The latest of four readings: contract run five compared the
    // successful url replace (2026-09-13, 34 of 34), the #418 probe measured
    // its no-op refusal two days after, #613 re-measured its wrong-typed
    // `path`, and #692 its refusals and `add`. The record below names the
    // other three.
    sandbox: WEBHOOK_PATCH_PROBE,
  }),
  row({
    operation: "DELETE /v1/notifications/webhooks/{id}",
    ungated: null,
    differences: [WEBHOOK_NO_DELIVERY],
    scenarios: [WEBHOOKS],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "GET /v1/notifications/webhooks-events/{id}",
    ungated: null,
    differences: [WEBHOOK_NO_DELIVERY, WEBHOOK_FORGED_TEST_UNKNOWN],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/notifications/webhooks-events/{id}/resend",
    ungated: null,
    differences: [WEBHOOK_NO_DELIVERY, WEBHOOK_RESEND_FORWARD_POLICY],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/notifications/verify-webhook-signature",
    ungated: null,
    differences: [WEBHOOK_VERIFY_REAL],
    scenarios: [WEBHOOKS],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),

  // ── Payment Method Tokens v3 ───────────────────────────────────────────
  row({
    operation: "POST /v3/vault/setup-tokens",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v3/vault/setup-tokens/{id}",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v3/vault/payment-tokens",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v3/vault/payment-tokens",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v3/vault/payment-tokens/{id}",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "DELETE /v3/vault/payment-tokens/{id}",
    ungated: null,
    differences: [VAULT_NO_INSTRUMENTS],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),

  // ── Transaction Search v1 ──────────────────────────────────────────────
  row({
    operation: "GET /v1/reporting/balances",
    ungated: null,
    differences: [BALANCES_DERIVED],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),

  // ── Invoicing v2 ───────────────────────────────────────────────────────
  row({
    operation: "POST /v2/invoicing/generate-next-invoice-number",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v2/invoicing/invoices",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [INVOICING],
    driftFields: [],
    sandbox: INVOICE_BODY_PROBE,
  }),
  row({
    operation: "GET /v2/invoicing/invoices",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v2/invoicing/invoices/{id}",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "PUT /v2/invoicing/invoices/{id}",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/send",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/cancel",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/payments",
    ungated: null,
    differences: [INVOICE_NO_HOSTED_PAGE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/generate-qr-code",
    ungated: null,
    differences: [INVOICE_QR_LOCAL],
    scenarios: [],
    driftFields: [],
    sandbox: INVOICE_QR_PROBE,
  }),

  // ── OAuth 2.0, Identity v1 and PayPal Emulator's own routes ─────────────────────
  row({
    operation: "POST /v1/oauth2/token",
    ungated: OAUTH_UNGATED,
    differences: [NO_CREDENTIAL_CHECK, LOGIN_TOKEN_SHAPE],
    scenarios: [OAUTH],
    driftFields: [],
    sandbox: CONTRACT_RUN_FIVE,
  }),
  row({
    operation: "GET /v1/identity/openidconnect/userinfo",
    ungated: USER_INFO_UNGATED,
    differences: [SYNTHETIC_IDENTITIES],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/identity/oauth2/userinfo",
    ungated: USER_INFO_UNGATED,
    differences: [SYNTHETIC_IDENTITIES],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /approve",
    ungated: APPROVE_UNGATED,
    differences: [PAYPAL_EMULATOR_APPROVAL],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/notifications/certs/{id}",
    ungated: CERTS_UNGATED,
    differences: [WEBHOOK_VERIFY_REAL],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),

  // ── Customer Disputes v1 ───────────────────────────────────────────────
  row({
    operation: "GET /v1/customer/disputes",
    ungated: DISPUTES_READ_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/customer/disputes/{id}",
    ungated: DISPUTES_READ_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/accept-claim",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/adjudicate",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [DISPUTE_ADJUDICATE],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/provide-evidence",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [DISPUTE_EVIDENCE_BYTES],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/send-message",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/make-offer",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/accept-offer",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/escalate",
    ungated: DISPUTES_ACTION_UNGATED,
    differences: [],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),

  // ── Payouts v1 ─────────────────────────────────────────────────────────
  row({
    operation: "POST /v1/payments/payouts",
    ungated: PAYOUTS_ACTION_UNGATED,
    differences: [PAYOUT_NO_MOVEMENT, PAYOUT_CREATE_WITHHOLDS],
    scenarios: [],
    driftFields: [],
    sandbox: PAYOUT_ENVELOPE_PROBE,
  }),
  row({
    operation: "GET /v1/payments/payouts/{id}",
    ungated: PAYOUTS_READ_UNGATED,
    differences: [PAYOUT_NO_MOVEMENT],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "GET /v1/payments/payouts-item/{id}",
    ungated: PAYOUTS_READ_UNGATED,
    differences: [PAYOUT_NO_MOVEMENT],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
  row({
    operation: "POST /v1/payments/payouts-item/{id}/cancel",
    ungated: PAYOUTS_ACTION_UNGATED,
    differences: [PAYOUT_NO_MOVEMENT],
    scenarios: [],
    driftFields: [],
    sandbox: UNVERIFIED,
  }),
];

// ─── How a row reads ─────────────────────────────────────────────────────────

/**
 * A braced segment (`{id}`) matches one segment; every other segment matches
 * itself. The same rule the replay table matches on, because a matrix row and
 * a replay row address the same operation.
 */
function matches(row: MatrixRow, segments: readonly string[]): boolean {
  return (
    row.segments.length === segments.length &&
    row.segments.every(
      (part, index) => part.startsWith("{") || part === segments[index],
    )
  );
}

/** The matrix row for a concrete request path, or null when there is none. */
export function matrixRowFor(
  method: string,
  segments: readonly string[],
): MatrixRow | null {
  const wanted = method.toUpperCase();
  return (
    COMPATIBILITY_MATRIX.find(
      (row) => row.method === wanted && matches(row, segments),
    ) ?? null
  );
}

/** Every row grouped for the page, in `MATRIX_FAMILIES` order. */
export const MATRIX_BY_FAMILY: ReadonlyArray<{
  family: MatrixFamily;
  rows: readonly MatrixRow[];
}> = MATRIX_FAMILIES.map((family) => ({
  family,
  rows: COMPATIBILITY_MATRIX.filter((row) => row.family === family),
}));

/** The column headings, in the order `matrixCells` answers them. */
export const MATRIX_COLUMNS = [
  "Operation",
  "Served offline",
  "Request validation",
  "Known deliberate differences",
  "Contract scenario coverage",
  "Last sandbox comparison",
] as const;

/**
 * One row as words, in `MATRIX_COLUMNS` order. The page renders this and the
 * guard reads it, so a cell cannot print one thing and be checked as another,
 * and missing evidence is the words `not verified` in both.
 */
export function matrixCells(row: MatrixRow): readonly string[] {
  const differences =
    row.differences.length === 0 ? NOT_VERIFIED : row.differences.join(" ");

  // An empty coverage cell is a FACT the guard proves, not missing evidence:
  // the same guard that credits every step a scenario calls fails when a row
  // claims a scenario nothing runs, so "no scenario reaches this operation"
  // is measured. `not verified` is reserved for what nobody has established.
  let coverage = "none";
  if (row.scenarios.length > 0) {
    coverage = row.scenarios.join("; ");
    if (row.driftFields.length > 0) {
      coverage += `. Recorded drift on ${row.driftFields.join(", ")}`;
    }
  }

  const sandbox =
    row.sandbox.kind === "compared"
      ? `${row.sandbox.commit} on ${row.sandbox.date}: ${row.sandbox.what}`
      : row.sandbox.why === null
        ? NOT_VERIFIED
        : `${NOT_VERIFIED}: ${row.sandbox.why}`;

  return [
    row.operation,
    row.servedOffline ? "yes" : "no",
    VALIDATION_LABELS[row.validation],
    differences,
    coverage,
    sandbox,
  ];
}

/** A run of a cell's text: prose, or code its source marked with backticks. */
export interface CellSpan {
  readonly kind: "prose" | "code";
  readonly text: string;
}

/**
 * A cell split at its backticks, the Markdown inline-code mark the evidence
 * prose uses for field names, pointers and values (`/0/op`, `from: 42`). The
 * page renders each code span as `<code>`, so no backtick reaches a reader as
 * text (#725). Two malformed marks are kept visible for the guard in
 * tests/unit/emulator-compatibility-matrix.test.ts to fail on, rather than
 * the page guessing what was meant: a backtick with no partner closes nothing
 * and stays in the prose, and an empty pair stays as an empty code span.
 */
export function cellSpans(cell: string): readonly CellSpan[] {
  const parts = cell.split("`");
  // An odd number of backticks splits into an even number of parts: the last
  // backtick has no partner, so it rejoins the prose it split.
  if (parts.length % 2 === 0) parts.push(parts.splice(-2).join("`"));
  return parts.flatMap((text, index): CellSpan[] => {
    const kind = index % 2 === 0 ? "prose" : "code";
    // An empty prose part is only the gap before, between or after code. An
    // empty code part is a typed pair with nothing in it, so it is kept.
    return kind === "prose" && text === "" ? [] : [{ kind, text }];
  });
}

/** The numbers the page states about itself, counted rather than typed. */
export const MATRIX_TALLY = {
  operations: COMPATIBILITY_MATRIX.length,
  vendored: COMPATIBILITY_MATRIX.filter(
    (row) => row.validation === "vendored-openapi",
  ).length,
  handwritten: COMPATIBILITY_MATRIX.filter(
    (row) => row.validation === "handwritten",
  ).length,
  unvalidated: COMPATIBILITY_MATRIX.filter((row) => row.validation === "none")
    .length,
  covered: COMPATIBILITY_MATRIX.filter((row) => row.scenarios.length > 0)
    .length,
  compared: COMPATIBILITY_MATRIX.filter(
    (row) => row.sandbox.kind === "compared",
  ).length,
} as const;
