/**
 * The contract suite's comparison model: what two answers to the same call
 * are compared on, and when a recorded difference accounts for one.
 *
 * Lives under lib/ so the two readers of it share ONE copy: the credentialed
 * contract run (tests/contract/support/drift.ts turns these entries into a
 * failure or a recorded note) and the dashboard's sandbox comparison
 * (lib/emulator/contract-compare.ts, #358), which classifies a developer's
 * own recordings with the same rule. Two copies of "is this difference
 * known" would disagree on exactly the response that mattered.
 *
 * What is compared is a PROJECTION, not the bodies:
 *
 *   status          the HTTP status
 *   keys            the set of response key paths
 *   error.name      PayPal's error name (`VALIDATION_ERROR`, …)
 *   error.details   the set of `field` + `issue` pairs, order-insensitive
 *   links           the set of `rel` + `method` pairs, order-insensitive
 *
 * Those five are what an integration branches on. Ids, timestamps, amounts
 * and hrefs are NOT compared: they differ by construction (a sandbox order id
 * is not an emulator order id), and a suite that compared them would fail
 * every run and be switched off within a week. They are normalised instead,
 * and only appear in the printed context.
 *
 * Nothing here imports vitest, which is the whole reason it could move: the
 * scenarios themselves still cannot be imported by lib/, because they assert.
 */

import { scrub } from "@/lib/scrub";

/** One answer, as far as the comparison reads it. */
export interface ComparedAnswer {
  status: number;
  /** Parsed JSON, `null` for an empty body, or the raw text otherwise. */
  body: unknown;
}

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
 * A difference the maintainer has already seen, recorded for the step in
 * lib/emulator/known-drift.ts.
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
  /**
   * True when an entry recorded for the step in lib/emulator/known-drift.ts
   * declares this difference, with a reason.
   */
  known: boolean;
  note?: string;
  /**
   * The entry recorded for the step on this field when it describes a
   * DIFFERENT difference: the answer moved after the entry was written, so
   * this one is new, and the failure prints both so the reader can see what
   * changed.
   */
  recorded?: KnownDrift;
}

/**
 * One value inside a diff line — a status, an error name, a link rel, an id.
 *
 * lib/redact.ts works on bodies, not scalars, so a bare value goes through
 * the shape gate only. That is the right gate for it: the values a diff
 * prints are short (`VALIDATION_ERROR`,
 * `/purchase_units/@reference_id=='default'/amount`), and what could hide in
 * one is a token or an email, which is precisely what `scrub` removes.
 */
export function redactValue(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return scrub(text ?? "null");
}

export function objectOf(body: unknown): Record<string, unknown> | null {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/**
 * One link as the projection reads it: `rel method`, defaulting the method
 * to HATEOAS's own GET.
 */
export function linkItem(link: unknown): string {
  const entry = objectOf(link);
  const rel = typeof entry?.rel === "string" ? entry.rel : "(no rel)";
  const method =
    typeof entry?.method === "string" ? entry.method.toUpperCase() : "GET";
  return `${rel} ${method}`;
}

/**
 * One error detail as the projection reads it: `field=… issue=…`, which is
 * what a client branches on.
 */
export function issueItem(detail: unknown): string {
  const entry = objectOf(detail);
  const issue = typeof entry?.issue === "string" ? entry.issue : "(none)";
  const field = typeof entry?.field === "string" ? entry.field : null;
  return field === null ? `issue=${issue}` : `field=${field} issue=${issue}`;
}

function linkSet(body: Record<string, unknown> | null): string[] {
  const links = body?.links;
  return Array.isArray(links) ? links.map(linkItem).sort() : [];
}

function issueSet(body: Record<string, unknown> | null): string[] {
  const details = body?.details;
  return Array.isArray(details) ? details.map(issueItem).sort() : [];
}

/**
 * Every key path in a body, arrays collapsed to `[]` and their elements
 * unioned.
 *
 * Object nodes are recorded as well as leaves, so a whole subtree PayPal
 * sends and the emulator omits (`payment_source`) reports at its own level
 * instead of as a page of missing leaves.
 */
export function keyPathsOf(value: unknown, prefix = ""): string[] {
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

/**
 * Whether a body is one of PayPal's error envelopes: `name` alongside
 * `message` or `details`. A resource whose own field happens to be `name` (a
 * catalog product) is not one, so both must be present.
 */
export function isErrorEnvelope(body: unknown): boolean {
  const object = objectOf(body);
  return (
    object !== null &&
    typeof object.name === "string" &&
    ("message" in object || "details" in object)
  );
}

export function normaliseExchange(
  exchange: ComparedAnswer,
): NormalisedExchange {
  const body = objectOf(exchange.body);
  return {
    status: exchange.status,
    keyPaths: [...new Set(keyPathsOf(exchange.body))].sort(),
    errorName:
      isErrorEnvelope(body) && typeof body?.name === "string"
        ? body.name
        : null,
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
  sandbox: ComparedAnswer,
  emulator: ComparedAnswer,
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
 * moves), the entry stops matching, and it sits in lib/emulator/known-drift.ts
 * forever telling the next reader the surfaces still disagree. So the absence
 * of a declared difference is a failure too, and the list stays honest by
 * construction.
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
export const NORMALISERS: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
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
