/**
 * Emulator drift detection — the part of this suite that produces a fix.
 *
 * Asserting that sandbox behaves as documented is worth something; telling a
 * maintainer WHICH emulator surface has fallen behind PayPal, and in which
 * field, is worth much more. So every contract step runs against both
 * surfaces and the two answers are compared here.
 *
 * The comparison itself (the five projected fields, how a `knownDrift` entry
 * matches a difference, the normalisers) lives in
 * lib/emulator/contract-drift.ts, because the dashboard's sandbox comparison
 * (#358) classifies a developer's own recordings with the same rule. This
 * module is the suite's half: turning those entries into a failure, or into
 * the note a green run records.
 */

import { expect } from "vitest";
import {
  driftEntries,
  normaliseForPrinting,
  staleKnownDrift,
  type DriftEntry,
  type KnownDrift,
} from "@/lib/emulator/contract-drift";
import type { ContractExchange, Surface } from "./exchange";
import { redactBody } from "./redact";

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
    "  for the step in lib/emulator/known-drift.ts: the field, its sandbox and",
    "  emulator lines above verbatim, and the reason.",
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
        `lib/emulator/known-drift.ts — a recorded difference that no ` +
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
