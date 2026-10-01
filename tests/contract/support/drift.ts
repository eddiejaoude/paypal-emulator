/**
 * Emulator drift detection — the part of this suite that produces a fix.
 *
 * Asserting that sandbox behaves as documented is worth something; telling a
 * maintainer WHICH emulator surface has fallen behind PayPal, and in which
 * field, is worth much more. So every contract step runs against both
 * surfaces and the two answers are compared here.
 *
 * What is compared is a PROJECTION, not the bodies:
 *
 *   status          the HTTP status
 *   keys            the set of top-level response keys
 *   error.name      PayPal's error name (`VALIDATION_ERROR`, …)
 *   error.details   the set of `field` + `issue` pairs, order-insensitive
 *   links           the set of `rel` + `method` pairs, order-insensitive
 *
 * Those five are what an integration branches on. Ids, timestamps, amounts
 * and hrefs are NOT compared: they differ by construction (a sandbox order id
 * is not an emulator order id), and a suite that compared them would fail
 * every run and be switched off within a week. They are normalised instead,
 * and only appear in the printed context.
 */

import { expect } from "vitest";
import type { ContractExchange, Surface } from "./exchange";
import { redactBody, redactValue } from "./redact";

/** The five compared surfaces of one response. */
export interface NormalisedExchange {
  status: number;
  /**
   * Every key PATH the body carries, sorted:
   * `purchase_units[].amount.currency_code`. Recursive on purpose — the
   * emulator's fidelity problems live one level down, in the fields an
   * integration reads (`payment_source`, `payer`, `billing_cycles[]
   * .pricing_scheme`, `subscriber`), and a top-level-only projection saw none
   * of them. Arrays collapse to `[]` and their elements are unioned, so a
   * one-element list and a three-element list of the same shape agree.
   */
  keyPaths: string[];
  /** `name` when the body is an error envelope, else null. */
  errorName: string | null;
  /** Sorted `field=… issue=…` strings from `details[]`. */
  issues: string[];
  /** Sorted `rel method` strings from `links[]`. */
  links: string[];
}

/**
 * The five things that are compared, as a closed set.
 *
 * A union rather than a `string`, because a `knownDrift` entry naming a field
 * that is not compared can never match anything: it would silently accept a
 * real difference on the field the author meant and — now that a stale entry
 * fails — report itself as stale forever. A typo is a compile error instead.
 */
export type DriftField =
  "status" | "keyPaths" | "error.name" | "error.details" | "links";

/**
 * A difference the maintainer has already seen, recorded on the step.
 *
 * Anchored to the DIFFERENCE, not to the field (#318). An entry that named
 * only `links` marked whatever the `links` comparison reported as known, so
 * an answer that moved after the entry was written was absorbed by it
 * silently: #264's step stayed red only because a second field drifted too.
 * `sandbox` and `emulator` are the two lines the run prints for the field,
 * verbatim, so an entry says exactly which difference it accounts for and a
 * changed answer on that field fails as new, printing what was recorded
 * beside what arrived.
 *
 * The strings rather than a hash, because a reviewer has to be able to read
 * what an entry pins; and they carry no ids, timestamps or hrefs, because the
 * projection compares none of those, so the only thing that rewords one is
 * an answer that changed.
 */
export interface KnownDrift {
  field: DriftField;
  /** The run's `sandbox :` line for this field, verbatim. */
  sandbox: string;
  /** The run's `emulator:` line for this field, verbatim. */
  emulator: string;
  /** Why it differs, and what would have to change to close it. */
  note: string;
}

export interface DriftEntry {
  field: DriftField;
  sandbox: string;
  emulator: string;
  /** True when the step declared this difference, with a reason. */
  known: boolean;
  note?: string;
  /**
   * The step's entry for this field when it records a DIFFERENT difference:
   * the answer moved after the entry was written, so this one is new, and
   * the failure prints both so the reader can see what changed.
   */
  recorded?: KnownDrift;
}

function objectOf(body: unknown): Record<string, unknown> | null {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** `links[]` as `rel method`, defaulting the method to HATEOAS's own GET. */
function linkSet(body: Record<string, unknown> | null): string[] {
  const links = body?.links;
  if (!Array.isArray(links)) return [];
  return links
    .map((link) => {
      const entry = objectOf(link);
      const rel = typeof entry?.rel === "string" ? entry.rel : "(no rel)";
      const method =
        typeof entry?.method === "string" ? entry.method.toUpperCase() : "GET";
      return `${rel} ${method}`;
    })
    .sort();
}

/** `details[]` as `field=… issue=…`, which is what a client branches on. */
function issueSet(body: Record<string, unknown> | null): string[] {
  const details = body?.details;
  if (!Array.isArray(details)) return [];
  return details
    .map((detail) => {
      const entry = objectOf(detail);
      const issue = typeof entry?.issue === "string" ? entry.issue : "(none)";
      const field = typeof entry?.field === "string" ? entry.field : null;
      return field === null
        ? `issue=${issue}`
        : `field=${field} issue=${issue}`;
    })
    .sort();
}

/**
 * Every key path in a body, arrays collapsed to `[]` and their elements
 * unioned.
 *
 * Object nodes are recorded as well as leaves, so a whole subtree PayPal
 * sends and the emulator omits (`payment_source`) reports at its own level
 * instead of as a page of missing leaves.
 */
function keyPathsOf(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) {
    const here = prefix === "" ? "[]" : `${prefix}[]`;
    return [here, ...value.flatMap((item) => keyPathsOf(item, here))];
  }
  const object = objectOf(value);
  if (object === null) return [];
  return Object.entries(object).flatMap(([key, child]) => {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    return [path, ...keyPathsOf(child, path)];
  });
}

export function normaliseExchange(
  exchange: ContractExchange,
): NormalisedExchange {
  const body = objectOf(exchange.body);
  // PayPal's error envelopes are the bodies that carry `name` alongside
  // `message`/`details`; a resource whose own field happens to be `name` (a
  // catalog product) is not one, so both must be present.
  const isError =
    body !== null &&
    typeof body.name === "string" &&
    ("message" in body || "details" in body);

  return {
    status: exchange.status,
    keyPaths: [...new Set(keyPathsOf(exchange.body))].sort(),
    errorName: isError && typeof body.name === "string" ? body.name : null,
    issues: issueSet(body),
    links: linkSet(body),
  };
}

/** `["a","b"]` vs `["b","c"]` → "only here: a" for each side. */
function setDifference(mine: string[], theirs: string[]): string {
  const missing = mine.filter((entry) => !theirs.includes(entry));
  return missing.length === 0 ? "(nothing extra)" : missing.join(", ");
}

/**
 * Every projected difference between the two answers, each marked known or
 * new. An empty list means the surfaces agree on everything that matters.
 */
export function driftEntries(
  sandbox: ContractExchange,
  emulator: ContractExchange,
  known: readonly KnownDrift[] = [],
): DriftEntry[] {
  const left = normaliseExchange(sandbox);
  const right = normaliseExchange(emulator);
  const entries: DriftEntry[] = [];

  const add = (field: DriftField, a: string, b: string): void => {
    const difference = { field, sandbox: a, emulator: b };
    const match = known.find((entry) => describes(entry, difference));
    const recorded =
      match === undefined
        ? known.find((entry) => entry.field === field)
        : undefined;
    entries.push({
      ...difference,
      known: match !== undefined,
      ...(match ? { note: match.note } : {}),
      ...(recorded ? { recorded } : {}),
    });
  };

  if (left.status !== right.status) {
    add("status", String(left.status), String(right.status));
  }
  if (left.errorName !== right.errorName) {
    add(
      "error.name",
      redactValue(left.errorName ?? undefined),
      redactValue(right.errorName ?? undefined),
    );
  }
  if (left.issues.join("|") !== right.issues.join("|")) {
    add(
      "error.details",
      `only sandbox: ${setDifference(left.issues, right.issues)}`,
      `only emulator: ${setDifference(right.issues, left.issues)}`,
    );
  }
  if (left.links.join("|") !== right.links.join("|")) {
    add(
      "links",
      `only sandbox: ${setDifference(left.links, right.links)}`,
      `only emulator: ${setDifference(right.links, left.links)}`,
    );
  }
  if (left.keyPaths.join("|") !== right.keyPaths.join("|")) {
    add(
      "keyPaths",
      `only sandbox: ${setDifference(left.keyPaths, right.keyPaths)}`,
      `only emulator: ${setDifference(right.keyPaths, left.keyPaths)}`,
    );
  }

  return entries;
}

/**
 * Whether a `knownDrift` entry accounts for one difference: the same field
 * AND the same two lines. The field alone is not enough (#318), or the entry
 * absorbs whatever that field reports next.
 */
function describes(
  entry: KnownDrift,
  difference: Pick<DriftEntry, "field" | "sandbox" | "emulator">,
): boolean {
  return (
    entry.field === difference.field &&
    entry.sandbox === difference.sandbox &&
    entry.emulator === difference.emulator
  );
}

/**
 * The `knownDrift` entries that no longer describe anything.
 *
 * A recorded difference is a debt, and a debt nobody is told has been paid is
 * a comment that outlives its truth: the emulator gets fixed (or PayPal
 * moves), the entry stops matching, and it sits on the step forever telling
 * the next reader the surfaces still disagree. So the absence of a declared
 * difference is a failure too, and the list stays honest by construction.
 *
 * An entry whose field still differs, but differently, describes nothing
 * either, and is stale by the same rule. `assertNoDrift` never gets that far
 * with one, because the moved difference has already failed as new.
 */
export function staleKnownDrift(
  entries: readonly DriftEntry[],
  known: readonly KnownDrift[],
): DriftField[] {
  return known
    .filter((entry) => !entries.some((found) => describes(entry, found)))
    .map((entry) => entry.field);
}

/** An id, a timestamp or an href — the values that differ by construction. */
const NORMALISERS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/,
    replacement: "<time>",
  },
  { pattern: /^https?:\/\/[^\s]+$/, replacement: "<url>" },
  // PayPal's own id shapes: ORD-…, P-…, PROD-…, I-…, WH-…, plus the bare
  // upper-case run an order id is.
  {
    pattern: /^(?:ORD|PROD|WH|P|I|CAP|AUTH|REFUND)-[A-Z0-9-]+$/,
    replacement: "<id>",
  },
  // The bare upper-case run an order or transaction id is. The lookahead is
  // load-bearing: without it this also swallows enum-like values of the same
  // length (`SUBSCRIPTION` and `NOTIFICATION` are both 12 characters), and
  // printing those as `<id>` hides the very values a reader is comparing.
  { pattern: /^(?=.*\d)[0-9A-Z]{12,20}$/, replacement: "<id>" },
];

/**
 * A body with the values that cannot match normalised away, so the printed
 * context shows SHAPE. Recursive, and it keeps every key — a missing key is
 * exactly what the reader is looking for.
 */
export function normaliseForPrinting(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normaliseForPrinting);
  const object = objectOf(value);
  if (object !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(object)) {
      out[key] =
        key === "debug_id" ? "<debug-id>" : normaliseForPrinting(child);
    }
    return out;
  }
  if (typeof value === "string") {
    for (const { pattern, replacement } of NORMALISERS) {
      if (pattern.test(value)) return replacement;
    }
  }
  return value;
}

/**
 * The failure message. It has to answer three questions without a follow-up
 * round trip: which call, which surface is wrong, and what to change.
 */
export function formatDrift(
  step: string,
  sandbox: ContractExchange,
  emulator: ContractExchange,
  entries: readonly DriftEntry[],
): string {
  const lines = [
    `Emulator drift — ${step}`,
    `  ${sandbox.method} ${sandbox.path}`,
    `  request headers (redacted): ${describeHeaders(sandbox.requestHeaders)}`,
    `  sandbox  → ${sandbox.status}` +
      (sandbox.debugId ? ` (paypal debug id ${sandbox.debugId})` : ""),
    `  emulator → ${emulator.status}`,
    "",
  ];
  for (const entry of entries) {
    const marker = entry.known
      ? " (known)"
      : entry.recorded
        ? " (changed since its knownDrift entry was recorded)"
        : "";
    lines.push(`  ${entry.field}${marker}`);
    lines.push(`    sandbox : ${entry.sandbox}`);
    lines.push(`    emulator: ${entry.emulator}`);
    if (entry.note) lines.push(`    note    : ${entry.note}`);
    if (entry.recorded) {
      lines.push(`    recorded sandbox : ${entry.recorded.sandbox}`);
      lines.push(`    recorded emulator: ${entry.recorded.emulator}`);
      lines.push(`    recorded note    : ${entry.recorded.note}`);
    }
    lines.push("");
  }
  lines.push(
    "  Normalised bodies (ids, timestamps, hrefs and debug ids replaced;",
    "  credentials and payer fields redacted):",
    redactedBody("sandbox", sandbox),
    redactedBody("emulator", emulator),
    "",
    "  Fix the emulator (lib/emulator/…) so it answers what PayPal answers,",
    "  or — if the difference is deliberate — record it as a knownDrift entry",
    "  on the step in tests/contract/support/scenarios.ts: the field, its",
    "  sandbox and emulator lines above verbatim, and the reason.",
  );
  return lines.join("\n");
}

/**
 * What a green run RECORDS: every declared difference, with the values.
 *
 * Printing the field names alone was the bug this exists to fix (#228): a
 * `knownDrift` entry is chosen over a code comment precisely because a RUN
 * can carry a datum a comment cannot. The entry that motivated it was waiting
 * for one, sandbox's own `field` for INVALID_CAPTURE_AMOUNT, and the first
 * run that printed the values supplied it: `field=/amount/value
 * issue=INVALID_CAPTURE_AMOUNT` (#318). The entry now records that pair until
 * the emulator emits it (#611). An entry that records "error.details differ"
 * and drops what they are is the comment with extra steps.
 *
 * Deliberately not `formatDrift`: that message is a FAILURE, down to its
 * "Fix the emulator" footer and both normalised bodies, and a green run has
 * nothing to fix. This is a note in the log, the values included.
 */
export function formatKnownDrift(
  step: string,
  entries: readonly DriftEntry[],
): string {
  const lines = [`\n${step}: known emulator difference(s):`];
  for (const entry of entries) {
    lines.push(`  ${entry.field}`);
    lines.push(`    sandbox : ${entry.sandbox}`);
    lines.push(`    emulator: ${entry.emulator}`);
    if (entry.note) lines.push(`    note    : ${entry.note}`);
  }
  return lines.join("\n");
}

/**
 * Fail on any difference the step has not accounted for — and on any it
 * accounts for that no longer happens. Otherwise record what still differs.
 *
 * Both failure directions matter. An undeclared difference is emulator drift;
 * a declared difference that has stopped occurring is a stale comment telling
 * the next reader the surfaces still disagree when they no longer do.
 *
 * It lives here rather than in the runner so it can be driven directly by
 * tests/unit/contract-drift.test.ts: the credentialed run cannot be executed
 * on demand, so the only way to know this prints what it promises is to call
 * it with a synthetic pair and read the warning. `known` is passed rather
 * than the step, because a support module that imported `ScenarioStep` would
 * close an import cycle through ./scenario.
 */
export function assertNoDrift(
  step: string,
  known: readonly KnownDrift[],
  sandboxExchange: ContractExchange,
  emulatorExchange: ContractExchange,
): void {
  const entries = driftEntries(sandboxExchange, emulatorExchange, known);

  if (entries.some((entry) => !entry.known)) {
    expect.fail(formatDrift(step, sandboxExchange, emulatorExchange, entries));
  }

  const stale = staleKnownDrift(entries, known);
  if (stale.length > 0) {
    expect.fail(
      `${step}: the surfaces now AGREE on ${stale.join(", ")}, but the step ` +
        `still declares a knownDrift entry for it. Delete that entry from ` +
        `tests/contract/support/scenarios.ts — a recorded difference that no ` +
        `longer happens tells the next reader the emulator is still wrong.`,
    );
  }

  if (entries.length > 0) console.warn(formatKnownDrift(step, entries));
}

function redactedBody(label: Surface, exchange: ContractExchange): string {
  const text = redactBody(
    exchange.path,
    normaliseForPrinting(exchange.body),
  ).split("\n");
  return [`  --- ${label} ---`, ...text.map((line) => `  ${line}`)].join("\n");
}

/**
 * The request's headers on one line, e.g.
 * `authorization=Bearer ••••••••, paypal-request-id=studio-contract-…`.
 *
 * Already redacted by the client that sent them, so this only has to make
 * them readable — what was presented, and under which request id, which is
 * half of what a PayPal support ticket asks for.
 */
function describeHeaders(headers: Record<string, string>): string {
  const shown = Object.entries(headers)
    .filter(([name]) => name !== "accept")
    .map(([name, value]) => `${name}=${value}`);
  return shown.length === 0 ? "(none)" : shown.join(", ");
}
