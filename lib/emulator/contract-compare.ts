/**
 * Compare one recorded sandbox answer with one recorded emulator answer to
 * the same operation (#358): every field that differs once the values that
 * differ by construction are normalised, each classified against the
 * evidence the repository already holds.
 *
 * WHAT IT READS, and what it never does. Two rows of the API Requests log:
 * a call the recording proxy forwarded to PayPal's sandbox (or replayed from
 * a cassette of one), and a call the emulator answered. It sends nothing.
 * Studio forwards to one target at a time (lib/env.ts `getMode`), so a fresh
 * call to both would need a mode switch between the halves, and sending a
 * WRITE to both creates state on each that neither can roll back. Recordings
 * the developer already made are the safe input.
 *
 * WHAT IT CLASSIFIES WITH. No new truth source:
 *
 *   • known measured drift — a `knownDrift` entry in
 *     lib/emulator/known-drift.ts, matched by the contract suite's own rule
 *     (lib/emulator/contract-drift.ts `driftEntries`): the projected field AND
 *     both of its values. A field name alone never makes a difference known.
 *   • documented intentional difference — a difference the compatibility
 *     matrix documents as a decision, anchored here to the field path and to
 *     the value the emulator sends by design (INTENTIONAL_DIFFERENCES).
 *   • unavailable evidence — the operation's matrix row records no
 *     credentialed comparison, so nothing can say whether it is known.
 *   • new — everything else, on an operation a credentialed run has compared.
 *
 * The two answers' ids are normalised for the comparison and NEVER matched
 * against each other: a sandbox order and an emulator order are different
 * resources on different targets, and the page that renders this lists them
 * apart for that reason.
 */

import pkg from "@/package.json";
import upstream from "@/lib/emulator/openapi/specs/upstream.json";
import { TRUNCATED_SUFFIX } from "@/lib/api-log-store";
import { CASSETTE_MISS_STATUS } from "@/lib/cassette";
import { scrub } from "@/lib/scrub";
import { VENDORED_SPECS } from "@/lib/emulator/openapi";
import {
  BALANCES_DERIVED,
  matrixRowFor,
  STUDIO_APPROVAL,
  SUBSCRIPTION_APPROVAL,
  type MatrixRow,
  type SandboxEvidence,
} from "@/lib/emulator/compatibility-matrix";
import {
  driftEntries,
  isErrorEnvelope,
  NORMALISERS,
  objectOf,
  type DriftEntry,
  type DriftField,
  type KnownDrift,
} from "@/lib/emulator/contract-drift";
import {
  knownDriftForOperation,
  type KnownDriftRecord,
} from "@/lib/emulator/known-drift";

// ─── Vocabulary ──────────────────────────────────────────────────────────────

/**
 * How one field differs, read with sandbox as the baseline: PayPal's answer
 * is what an integration is written against, so "added" is a field only the
 * emulator sends and "removed" one only sandbox sends.
 */
export type ChangeKind = "added" | "removed" | "type-changed" | "value-changed";

export const CHANGE_LABELS: Record<ChangeKind, string> = {
  added: "Added",
  removed: "Removed",
  "type-changed": "Type changed",
  "value-changed": "Value changed",
};

export type Classification = "new" | "documented" | "known" | "unavailable";

export const CLASSIFICATION_LABELS: Record<Classification, string> = {
  new: "New",
  documented: "Documented intentional difference",
  known: "Known measured drift",
  unavailable: "Unavailable evidence",
};

/** The row order the page renders classifications in, most urgent first. */
export const CLASSIFICATION_ORDER: readonly Classification[] = [
  "new",
  "unavailable",
  "known",
  "documented",
];

/** The path a difference in the HTTP status is reported under. */
export const STATUS_PATH = "(HTTP status)";

/** What the page says it normalised, in one place so it cannot drift. */
export const NORMALISED_VALUES: readonly string[] = [
  "timestamps become <time>",
  "PayPal and Studio resource ids become <id>",
  "the host of every link becomes <host>, and the emulator's /api/mock prefix is dropped, so a link keeps its path",
  "debug_id becomes <debug-id>",
];

/** One field that differs after normalisation. */
export interface FieldChange {
  /** `purchase_units[0].amount.value`, `links[rel=self].href`, or STATUS_PATH. */
  path: string;
  change: ChangeKind;
  /** The normalised sandbox value as printed, or null when sandbox has none. */
  sandbox: string | null;
  /** The normalised emulator value as printed, or null when it has none. */
  emulator: string | null;
}

export interface ClassifiedChange extends FieldChange {
  classification: Classification;
  /** The sentence that classified it: a recorded note, or why none could. */
  reason: string;
  /** For `known`: the contract step whose entry describes this difference. */
  record?: KnownDriftRecord;
  /**
   * For any other class: an entry recorded on the same projected field that
   * describes DIFFERENT values. Shown so a reader can see the difference
   * moved, which is exactly the case a field-name match would have hidden.
   */
  recordedElsewhere?: { record: KnownDriftRecord; entry: KnownDrift };
}

/** The repository the evidence cites, from package.json rather than typed. */
export const REPOSITORY_URL = pkg.homepage.replace(/#.*$/, "");

/** `#418` in a note, as a link to that issue on the repository. */
export function issueUrl(issue: number): string {
  return `${REPOSITORY_URL}/issues/${issue}`;
}

/** A cited commit, as a link the reader can open. */
export function commitUrl(commit: string): string {
  return `${REPOSITORY_URL}/commit/${commit}`;
}

// ─── Eligibility ─────────────────────────────────────────────────────────────

/** A recorded call, as far as the comparison reads one. */
export interface RecordedAnswer {
  method: string;
  /** Path and query string, e.g. `/v2/checkout/orders/5O1…?fields=x`. */
  path: string;
  status: number;
  /** `sandbox`, `cassette` or `emulator`, as the proxy recorded it. */
  target: string;
  requestBody: string;
  responseBody: string;
}

/**
 * Why a pair cannot be compared:
 *
 *   unsupported   there is nothing on the other side to compare with — the
 *                 emulator does not serve the operation, or the row is not a
 *                 PayPal answer at all;
 *   unsafe        comparing would mean sending a write again, because the
 *                 two recordings answered different inputs;
 *   unavailable   the evidence that would be compared was not kept whole.
 */
export type Refusal = {
  kind: "unsupported" | "unsafe" | "unavailable";
  reason: string;
};

export const REFUSAL_LABELS: Record<Refusal["kind"], string> = {
  unsupported: "Unsupported",
  unsafe: "Unsafe to compare",
  unavailable: "Evidence unavailable",
};

/** The targets whose recorded answer is PayPal's own. */
const SANDBOX_TARGETS: readonly string[] = ["sandbox", "cassette"];

/** The matrix row a recorded call addresses, or null. */
export function operationRowFor(
  answer: Pick<RecordedAnswer, "method" | "path">,
): MatrixRow | null {
  const [pathname = ""] = answer.path.split("?");
  return matrixRowFor(answer.method, pathname.split("/").filter(Boolean));
}

/**
 * A stored body as JSON, or why it cannot be read as JSON.
 *
 * An empty body is `null`, which is a real answer (a 204). A body the proxy
 * cut at its storage cap is refused by name rather than parsed: half a body
 * would report its missing half as removed fields.
 */
function parseStored(
  text: string,
  side: "sandbox" | "emulator",
  part: "request" | "response",
): { ok: true; value: unknown } | { ok: false; refusal: Refusal } {
  if (text === "") return { ok: true, value: null };
  if (text.endsWith(TRUNCATED_SUFFIX)) {
    return {
      ok: false,
      refusal: {
        kind: "unavailable",
        reason:
          `The ${side} ${part} body was cut at Studio's storage limit when it ` +
          `was recorded, so its shape cannot be read whole. Make the call ` +
          `again with a smaller answer, or compare a different recording.`,
      },
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      refusal: {
        kind: "unavailable",
        reason:
          `The ${side} ${part} body is not JSON, so it has no fields to ` +
          `compare.`,
      },
    };
  }
}

/** A sandbox recording's verdict: the operation it addresses, or why not. */
export type SandboxVerdict =
  { ok: true; row: MatrixRow } | { ok: false; refusal: Refusal };

/**
 * Whether a recording can be the SANDBOX half of a comparison, and the
 * operation it addresses when it can.
 */
export function sandboxEligibility(answer: RecordedAnswer): SandboxVerdict {
  const call = `${answer.method.toUpperCase()} ${answer.path.split("?")[0]}`;
  if (!SANDBOX_TARGETS.includes(answer.target)) {
    return {
      ok: false,
      refusal: {
        kind: "unsupported",
        reason:
          "The emulator answered this call, not PayPal's sandbox, so there " +
          "is no sandbox answer to compare.",
      },
    };
  }
  if (answer.target === "cassette" && answer.status === CASSETTE_MISS_STATUS) {
    return {
      ok: false,
      refusal: {
        kind: "unsupported",
        reason:
          "This is Studio's own answer to a call the cassette did not hold, " +
          "not a recorded sandbox answer.",
      },
    };
  }
  if (answer.status === 0) {
    return {
      ok: false,
      refusal: {
        kind: "unavailable",
        reason:
          "The call never reached PayPal, so there is no sandbox answer to " +
          "compare.",
      },
    };
  }
  const row = operationRowFor(answer);
  if (row === null) {
    return {
      ok: false,
      refusal: {
        kind: "unsupported",
        reason:
          `The emulator does not serve ${call}, so there is no emulator ` +
          `answer to compare it with. The compatibility matrix lists every ` +
          `operation it serves.`,
      },
    };
  }
  if (row.family === "Studio's own routes") {
    return {
      ok: false,
      refusal: {
        kind: "unsupported",
        reason:
          `${row.operation} is Studio's own route rather than a PayPal API, ` +
          `so sandbox has no answer of its own to compare.`,
      },
    };
  }
  const body = parseStored(answer.responseBody, "sandbox", "response");
  if (!body.ok) return body;
  return { ok: true, row };
}

/** Whether an emulator recording answers the same operation as `row`. */
export function isEmulatorCandidate(
  answer: RecordedAnswer,
  row: MatrixRow,
): boolean {
  return answer.target === "emulator" && operationRowFor(answer) === row;
}

// ─── Normalisation ───────────────────────────────────────────────────────────

/**
 * Studio's emulator path prefix, which every link the emulator mints carries
 * (lib/env.ts `getMockBaseUrl`). The recording proxy at /api/paypal rewrites
 * no link, so no recorded answer carries that prefix.
 */
const STUDIO_MOCK_PREFIX = "/api/mock";

function normaliseScalar(value: string): string {
  for (const { pattern, replacement } of NORMALISERS) {
    if (replacement !== "<url>" && pattern.test(value)) return replacement;
  }
  return value;
}

/**
 * An href with its host replaced and its path kept: the HATEOAS host is the
 * target's, by construction, and the path is the contract (which resource,
 * which action). Ids in the path and in the query become `<id>`.
 */
function normaliseHref(href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  let pathname = url.pathname;
  if (
    pathname === STUDIO_MOCK_PREFIX ||
    pathname.startsWith(`${STUDIO_MOCK_PREFIX}/`)
  ) {
    pathname = pathname.slice(STUDIO_MOCK_PREFIX.length) || "/";
  }
  // Segments are compared as recorded, never decoded: an id the normalisers
  // know is plain alphanumerics either way, and decodeURIComponent throws on
  // a malformed escape (`%zz`), which would take the page down with it.
  const path = pathname.split("/").map(normaliseScalar).join("/");
  const query = [...url.searchParams.entries()]
    .map(([key, value]) => `${key}=${normaliseScalar(value)}`)
    .join("&");
  return `<host>${path}${query === "" ? "" : `?${query}`}`;
}

/** A body with every value that differs by construction normalised. */
export function normaliseForComparison(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normaliseForComparison);
  const object = objectOf(value);
  if (object !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(object)) {
      out[key] =
        key === "debug_id" ? "<debug-id>" : normaliseForComparison(child);
    }
    return out;
  }
  if (typeof value === "string") {
    return /^https?:\/\//.test(value)
      ? normaliseHref(value)
      : normaliseScalar(value);
  }
  return value;
}

// ─── The structural diff ─────────────────────────────────────────────────────

/** The most differences one comparison lists; the rest are counted. */
export const MAX_CHANGES = 200;

type JsonType = "object" | "array" | "string" | "number" | "boolean" | "null";

function typeOf(value: unknown): JsonType {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "string";
}

/** A value as one short, scrubbed line. */
function printable(value: unknown): string {
  const type = typeOf(value);
  if (type === "object") {
    const count = Object.keys(value as object).length;
    return `an object with ${count} ${count === 1 ? "field" : "fields"}`;
  }
  if (type === "array") {
    const count = (value as unknown[]).length;
    return `a list of ${count} ${count === 1 ? "item" : "items"}`;
  }
  return scrub(JSON.stringify(value ?? null));
}

/**
 * The key an array element is addressed by: `rel=self` when every element of
 * both arrays is a link with a `rel`, its index otherwise. Links are keyed
 * because their order is not the contract; nothing else is, because an id
 * is never read for meaning.
 */
function elementKeys(
  a: readonly unknown[],
  b: readonly unknown[],
): Array<{
  label: string;
  left: unknown;
  right: unknown;
  inLeft: boolean;
  inRight: boolean;
}> {
  const relOf = (item: unknown): string | null => {
    const rel = objectOf(item)?.rel;
    return typeof rel === "string" ? rel : null;
  };
  const keyed =
    a.length + b.length > 0 &&
    [...a, ...b].every((item) => relOf(item) !== null) &&
    new Set(a.map(relOf)).size === a.length &&
    new Set(b.map(relOf)).size === b.length;
  if (keyed) {
    const rels = [...new Set([...a.map(relOf), ...b.map(relOf)])];
    return rels.map((rel) => {
      const left = a.find((item) => relOf(item) === rel);
      const right = b.find((item) => relOf(item) === rel);
      return {
        label: `[rel=${rel}]`,
        left,
        right,
        inLeft: left !== undefined,
        inRight: right !== undefined,
      };
    });
  }
  const length = Math.max(a.length, b.length);
  return Array.from({ length }, (_, index) => ({
    label: `[${index}]`,
    left: a[index],
    right: b[index],
    inLeft: index < a.length,
    inRight: index < b.length,
  }));
}

function walk(
  path: string,
  sandbox: unknown,
  emulator: unknown,
  out: FieldChange[],
): void {
  const left = typeOf(sandbox);
  const right = typeOf(emulator);
  if (left !== right) {
    out.push({
      path,
      change: "type-changed",
      sandbox: `${left}: ${printable(sandbox)}`,
      emulator: `${right}: ${printable(emulator)}`,
    });
    return;
  }
  if (left === "object") {
    const a = sandbox as Record<string, unknown>;
    const b = emulator as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const child = path === "" ? key : `${path}.${key}`;
      if (!(key in b)) {
        out.push({
          path: child,
          change: "removed",
          sandbox: printable(a[key]),
          emulator: null,
        });
      } else if (!(key in a)) {
        out.push({
          path: child,
          change: "added",
          sandbox: null,
          emulator: printable(b[key]),
        });
      } else {
        walk(child, a[key], b[key], out);
      }
    }
    return;
  }
  if (left === "array") {
    for (const element of elementKeys(
      sandbox as unknown[],
      emulator as unknown[],
    )) {
      const child = `${path}${element.label}`;
      if (!element.inRight) {
        out.push({
          path: child,
          change: "removed",
          sandbox: printable(element.left),
          emulator: null,
        });
      } else if (!element.inLeft) {
        out.push({
          path: child,
          change: "added",
          sandbox: null,
          emulator: printable(element.right),
        });
      } else {
        walk(child, element.left, element.right, out);
      }
    }
    return;
  }
  if (sandbox !== emulator) {
    out.push({
      path,
      change: "value-changed",
      sandbox: printable(sandbox),
      emulator: printable(emulator),
    });
  }
}

/**
 * Every field that differs between two answers after normalisation: added,
 * removed, type-changed and value-changed, in document order, the HTTP
 * status first. An empty list means the two agree on every field.
 */
export function fieldChanges(
  sandbox: { status: number; body: unknown },
  emulator: { status: number; body: unknown },
): FieldChange[] {
  const out: FieldChange[] = [];
  if (sandbox.status !== emulator.status) {
    out.push({
      path: STATUS_PATH,
      change: "value-changed",
      sandbox: String(sandbox.status),
      emulator: String(emulator.status),
    });
  }
  walk(
    "",
    normaliseForComparison(sandbox.body),
    normaliseForComparison(emulator.body),
    out,
  );
  return out;
}

// ─── Classification ──────────────────────────────────────────────────────────

/**
 * A difference the matrix documents as a decision, anchored to the field and
 * to the value the emulator sends BY DESIGN. The field path alone is not
 * enough, for the reason a `knownDrift` entry is not matched by field: an
 * approve link that pointed somewhere else would be a new difference, and a
 * rule keyed on `href` would call it documented.
 */
export interface IntentionalDifference {
  /** Matrix operations, by the strings the matrix rows carry. */
  readonly operations: readonly string[];
  readonly path: RegExp;
  readonly change: ChangeKind;
  /** The printed emulator value this decision produces. */
  readonly emulator: RegExp;
  /** The matrix's own sentence for the decision. */
  readonly difference: string;
}

export const INTENTIONAL_DIFFERENCES: readonly IntentionalDifference[] = [
  {
    // The approve leg is Studio's own page (app/approve/page.tsx, minted by
    // lib/env.ts), where sandbox's points at paypal.com's checkout.
    operations: ["POST /v2/checkout/orders", "GET /v2/checkout/orders/{id}"],
    path: /^links\[rel=(?:approve|payer-action)\]\.href$/,
    change: "value-changed",
    emulator: /^"<host>\/approve[?/"]/,
    difference: STUDIO_APPROVAL,
  },
  {
    operations: [
      "POST /v1/billing/subscriptions",
      "GET /v1/billing/subscriptions/{id}",
    ],
    path: /^links\[rel=approve\]\.href$/,
    change: "value-changed",
    emulator: /^"<host>\/approve[?/"]/,
    difference: SUBSCRIPTION_APPROVAL,
  },
  {
    // lib/emulator/handlers/reporting.ts writes money(0, currency).
    operations: ["GET /v1/reporting/balances"],
    path: /^balances\[\d+\]\.withheld_balance\.value$/,
    change: "value-changed",
    emulator: /^"0\.00"$/,
    difference: BALANCES_DERIVED,
  },
];

/**
 * The projected fields a change would move, as the contract suite projects
 * an answer (lib/emulator/contract-drift.ts). Empty for a value the
 * projection does not compare (an amount, a status enum, an href), which is
 * why such a change can never be known drift: no credentialed run measured
 * it.
 */
function projectionsOf(
  change: FieldChange,
  sandboxBody: unknown,
  emulatorBody: unknown,
): DriftField[] {
  if (change.path === STATUS_PATH) return ["status"];
  const fields: DriftField[] = [];
  if (change.change === "added" || change.change === "removed") {
    fields.push("keyPaths");
    if (/^links\[[^\]]+\]$/.test(change.path)) fields.push("links");
    if (/^details\[\d+\]$/.test(change.path)) fields.push("error.details");
    return fields;
  }
  if (change.change === "type-changed") fields.push("keyPaths");
  if (
    change.path === "name" &&
    (isErrorEnvelope(sandboxBody) || isErrorEnvelope(emulatorBody))
  ) {
    fields.push("error.name");
  }
  if (/^details\[\d+\]\.(?:issue|field)$/.test(change.path)) {
    fields.push("error.details");
  }
  if (/^links\[[^\]]+\]\.(?:rel|method)$/.test(change.path)) {
    fields.push("links");
  }
  return fields;
}

function ownerOf(
  drift: DriftEntry,
  owned: ReadonlyArray<{ record: KnownDriftRecord; entry: KnownDrift }>,
): { record: KnownDriftRecord; entry: KnownDrift } | undefined {
  return owned.find(
    ({ entry }) =>
      entry.field === drift.field &&
      entry.sandbox === drift.sandbox &&
      entry.emulator === drift.emulator,
  );
}

function classify(
  change: FieldChange,
  row: MatrixRow,
  drift: readonly DriftEntry[],
  owned: ReadonlyArray<{ record: KnownDriftRecord; entry: KnownDrift }>,
  bodies: { sandbox: unknown; emulator: unknown },
): ClassifiedChange {
  const touched = projectionsOf(change, bodies.sandbox, bodies.emulator)
    .map((field) => drift.find((entry) => entry.field === field))
    .filter((entry): entry is DriftEntry => entry !== undefined);

  if (touched.length > 0 && touched.every((entry) => entry.known)) {
    const first = touched[0];
    const owner = first === undefined ? undefined : ownerOf(first, owned);
    if (owner !== undefined) {
      return {
        ...change,
        classification: "known",
        reason: owner.entry.note,
        record: owner.record,
      };
    }
  }

  // The entry recorded on a touched field that describes other values: the
  // difference moved after it was measured, so it is not known, and the
  // reader is shown what was recorded beside what arrived.
  const moved = touched.find((entry) => entry.recorded !== undefined);
  const recordedElsewhere = moved?.recorded
    ? owned.find(({ entry }) => entry === moved.recorded)
    : undefined;
  const extra = recordedElsewhere ? { recordedElsewhere } : {};

  const intentional = INTENTIONAL_DIFFERENCES.find(
    (rule) =>
      rule.operations.includes(row.operation) &&
      rule.change === change.change &&
      rule.path.test(change.path) &&
      change.emulator !== null &&
      rule.emulator.test(change.emulator),
  );
  if (intentional !== undefined) {
    return {
      ...change,
      ...extra,
      classification: "documented",
      reason: intentional.difference,
    };
  }

  if (row.sandbox.kind === "not-verified") {
    return {
      ...change,
      ...extra,
      classification: "unavailable",
      reason:
        `No credentialed contract run has compared ${row.operation} with ` +
        `PayPal's sandbox, so the repository holds no measurement that could ` +
        `say whether this difference is known.` +
        (row.sandbox.why === null ? "" : ` ${row.sandbox.why}.`),
    };
  }

  return {
    ...change,
    ...extra,
    classification: "new",
    reason:
      touched.length === 0
        ? "No contract measurement records this field: the contract suite " +
          "compares status, key paths, error name, error details and link " +
          "relations, and this value is none of those. A value difference " +
          "can come from what each request created, so compare the two " +
          "inputs before treating it as emulator drift."
        : "No recorded difference describes these values. If the emulator " +
          "should answer what sandbox answered, this is emulator drift.",
  };
}

// ─── Evidence ────────────────────────────────────────────────────────────────

/** The vendored OpenAPI document an operation is published in. */
export interface OpenApiSource {
  /** `openapi/checkout_orders_v2.json`. */
  document: string;
  commit: string;
  url: string;
}

/**
 * Every vendored slice is searched, gated or not: Customer Disputes v1 and
 * Payouts v1 are published documents too, they are just not the gate's.
 */
export function openApiSourceFor(row: MatrixRow): OpenApiSource | null {
  const method = row.method.toLowerCase();
  for (const spec of VENDORED_SPECS) {
    for (const [template, methods] of Object.entries(spec.paths)) {
      const segments = template.split("/").filter(Boolean);
      const sameShape =
        segments.length === row.segments.length &&
        segments.every((part, index) => {
          const mine = row.segments[index] ?? "";
          return part.startsWith("{") ? mine.startsWith("{") : part === mine;
        });
      if (sameShape && method in methods) {
        return {
          document: spec.source,
          commit: spec.commit,
          url: `https://github.com/${upstream.repository}/blob/${spec.commit}/${spec.source}`,
        };
      }
    }
  }
  return null;
}

export interface ComparisonEvidence {
  operation: string;
  openapi: OpenApiSource | null;
  /** The matrix row's latest credentialed comparison, or why there is none. */
  measurement: SandboxEvidence;
  /** The contract scenarios whose steps call this operation. */
  scenarios: readonly string[];
  /** Every decision the matrix documents for this operation, as sentences. */
  documented: readonly string[];
}

export function evidenceFor(row: MatrixRow): ComparisonEvidence {
  return {
    operation: row.operation,
    openapi: openApiSourceFor(row),
    measurement: row.sandbox,
    scenarios: row.scenarios,
    documented: row.differences,
  };
}

// ─── The comparison ──────────────────────────────────────────────────────────

export interface Comparison {
  row: MatrixRow;
  changes: ClassifiedChange[];
  /** How many differences were found past MAX_CHANGES and not listed. */
  unlisted: number;
  counts: Record<Classification, number>;
  evidence: ComparisonEvidence;
}

/** A comparison, or the refusal that stands in for one. */
export type ComparisonResult =
  { ok: true; comparison: Comparison } | { ok: false; refusal: Refusal };

/**
 * Compare a sandbox recording with an emulator recording, or say why the two
 * cannot be compared.
 */
export function compareRecordings(
  sandbox: RecordedAnswer,
  emulator: RecordedAnswer,
): ComparisonResult {
  const eligible = sandboxEligibility(sandbox);
  if (!eligible.ok) return eligible;
  const { row } = eligible;

  if (!isEmulatorCandidate(emulator, row)) {
    return {
      ok: false,
      refusal: {
        kind: "unsupported",
        reason:
          emulator.target !== "emulator"
            ? "The second recording was not answered by the emulator."
            : `The two recordings are different operations: sandbox answered ` +
              `${row.operation}, the emulator ${emulator.method.toUpperCase()} ` +
              `${emulator.path.split("?")[0]}.`,
      },
    };
  }

  const sandboxBody = parseStored(sandbox.responseBody, "sandbox", "response");
  if (!sandboxBody.ok) return sandboxBody;
  const emulatorBody = parseStored(
    emulator.responseBody,
    "emulator",
    "response",
  );
  if (!emulatorBody.ok) return emulatorBody;

  if (row.method !== "GET") {
    const sentA = parseStored(sandbox.requestBody, "sandbox", "request");
    if (!sentA.ok) return sentA;
    const sentB = parseStored(emulator.requestBody, "emulator", "request");
    if (!sentB.ok) return sentB;
    if (
      fieldChanges(
        { status: 0, body: sentA.value },
        { status: 0, body: sentB.value },
      ).length > 0
    ) {
      return {
        ok: false,
        refusal: {
          kind: "unsafe",
          reason:
            `${row.operation} changes state, and these two recordings sent ` +
            `different request bodies, so their answers are to different ` +
            `inputs. Studio will not send the write again to line them up: ` +
            `neither target can roll it back. Compare an emulator recording ` +
            `that sent the same body.`,
        },
      };
    }
  }

  const a = { status: sandbox.status, body: sandboxBody.value };
  const b = { status: emulator.status, body: emulatorBody.value };
  // Every entry recorded on this operation, with the step that owns it, so a
  // match can cite the step and the note it came from.
  const owned = knownDriftForOperation(row.operation).flatMap((record) =>
    record.entries.map((entry) => ({ record, entry })),
  );
  const drift = driftEntries(
    a,
    b,
    owned.map(({ entry }) => entry),
  );

  const all = fieldChanges(a, b).map((change) =>
    classify(change, row, drift, owned, {
      sandbox: a.body,
      emulator: b.body,
    }),
  );
  const counts: Record<Classification, number> = {
    new: 0,
    documented: 0,
    known: 0,
    unavailable: 0,
  };
  for (const change of all) counts[change.classification] += 1;

  return {
    ok: true,
    comparison: {
      row,
      changes: all.slice(0, MAX_CHANGES),
      unlisted: Math.max(0, all.length - MAX_CHANGES),
      counts,
      evidence: evidenceFor(row),
    },
  };
}
