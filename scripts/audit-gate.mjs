#!/usr/bin/env node
/**
 * audit-gate — `npm audit` for the dependencies Studio actually ships.
 *
 *   npm run audit:prod
 *
 * Plain `npm audit --omit=dev` exits non-zero for *any* advisory at *any*
 * severity, so a moderate advisory in a transitive package with no published
 * patch blocks every unrelated PR until upstream ships one. Nothing a
 * contributor can do in their branch clears it, and the usual response — pass
 * `--audit-level=critical` and forget — hides the advisories that do have a
 * fix.
 *
 * So this gate splits the report in two:
 *
 *   blocking  severity >= high AND npm reports a fix (`fixAvailable`), i.e.
 *             `npm audit fix` or a dependency bump clears it today. Exit 1.
 *   reported   everything else — no fix published yet, or below high. Printed,
 *             annotated in the Actions log as a warning, and written to the
 *             step summary so it is visible without failing the run.
 *
 * `high` is the blocking threshold because Studio is a loopback-only developer
 * tool with no multi-tenant surface: a moderate advisory is worth a warning and
 * a dependabot PR, not a merge block. Anything high or critical WITH a fix is
 * a one-line lockfile change and stays a hard failure.
 *
 * Exit codes: 0 clean or all-waived, 1 blocking advisories (or npm audit
 * itself failed — a gate that cannot run must never pass silently).
 */

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** npm's severity ladder, weakest first. */
const SEVERITY_ORDER = ["info", "low", "moderate", "high", "critical"];

/** Severity at and above which a *fixable* advisory fails the run. */
export const BLOCKING_SEVERITY = "high";

const rank = (severity) => {
  const i = SEVERITY_ORDER.indexOf(String(severity));
  // An unknown severity is treated as the worst case rather than ignored.
  return i === -1 ? SEVERITY_ORDER.length : i;
};

/** Does npm say this advisory can be fixed right now? */
const hasFix = (fixAvailable) => fixAvailable !== false && fixAvailable != null;

/**
 * One classified advisory.
 *
 * @typedef {object} Advisory
 * @property {string} name       package the advisory is against
 * @property {string} severity   npm severity, or "unknown"
 * @property {string} range      vulnerable version range
 * @property {boolean} fix       npm reports a fix is available
 * @property {string} fixHint    the bump that clears it, or why it cannot be
 * @property {string | null} why set when there is no fix: what is missing
 */

/**
 * Split an `npm audit --json` report into the advisories that block a merge
 * and the ones that are only reported.
 *
 * @param {{ vulnerabilities?: Record<string, Record<string, unknown>> }} report
 * @returns {{ blocking: Advisory[], reported: Advisory[] }}
 */
export function classifyAdvisories(report) {
  const blocking = [];
  const reported = [];

  for (const [name, v] of Object.entries(report?.vulnerabilities ?? {})) {
    const fix = hasFix(v.fixAvailable);
    const entry = {
      name: v.name ?? name,
      severity: String(v.severity ?? "unknown"),
      range: v.range ?? "",
      fix,
      // `fixAvailable` is `true`, `false`, or the bump that clears it.
      fixHint:
        typeof v.fixAvailable === "object" && v.fixAvailable !== null
          ? `${v.fixAvailable.name}@${v.fixAvailable.version}${
              v.fixAvailable.isSemVerMajor ? " (semver-major)" : ""
            }`
          : fix
            ? "npm audit fix"
            : "no fix published",
      why: fix
        ? null
        : `no published fix for ${v.name ?? name}${v.range ? ` ${v.range}` : ""}`,
    };
    if (fix && rank(entry.severity) >= rank(BLOCKING_SEVERITY))
      blocking.push(entry);
    else reported.push(entry);
  }

  const bySeverity = (a, b) =>
    rank(b.severity) - rank(a.severity) || a.name.localeCompare(b.name);
  return {
    blocking: blocking.sort(bySeverity),
    reported: reported.sort(bySeverity),
  };
}

/** One markdown table row per advisory. */
const row = (a) =>
  `| \`${a.name}\` | ${a.severity} | ${a.range || "—"} | ${a.fixHint} |`;

function summarize({ blocking, reported }) {
  const lines = [];
  lines.push(`## npm audit (production dependencies)`, "");
  if (!blocking.length && !reported.length) {
    lines.push("No advisories.");
  } else {
    const table = (title, rows) => [
      `### ${title}`,
      "",
      "| Package | Severity | Vulnerable range | Fix |",
      "| ------- | -------- | ---------------- | --- |",
      ...rows.map(row),
      "",
    ];
    if (blocking.length)
      lines.push(
        ...table(
          `Blocking — fixable, severity >= ${BLOCKING_SEVERITY}`,
          blocking,
        ),
      );
    if (reported.length)
      lines.push(
        ...table("Reported only — no published fix, or below high", reported),
      );
  }
  return lines.join("\n");
}

function main() {
  const audit = spawnSync(
    "npm",
    ["audit", "--omit=dev", "--json", "--audit-level=info"],
    { encoding: "utf8", shell: process.platform === "win32" },
  );

  let report;
  try {
    report = JSON.parse(audit.stdout);
  } catch {
    console.error("✗ npm audit did not produce JSON — the gate cannot run.");
    console.error(audit.stderr || audit.stdout || "(no output)");
    process.exit(1);
  }

  // A registry that timed out or refused answers with `error` (whose summary is
  // often empty) plus a top-level `message`. Print whichever one says
  // something: a gate that cannot reach the advisory database must fail
  // visibly, never pass by default.
  if (report.error) {
    const why =
      report.error.summary ||
      report.error.detail ||
      report.message ||
      report.error.code ||
      "unknown error";
    console.error(`✗ npm audit could not run: ${why}`);
    process.exit(1);
  }

  const result = classifyAdvisories(report);

  for (const a of result.reported) {
    const message = `npm audit: ${a.name} ${a.severity} — ${a.fix ? a.fixHint : a.why}; reported, not blocking`;
    console.log(
      process.env.GITHUB_ACTIONS ? `::warning::${message}` : `  ⚠ ${message}`,
    );
  }
  for (const a of result.blocking) {
    console.error(`  ✗ ${a.name} ${a.severity} — fix: ${a.fixHint}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summarize(result)}\n`);
  }

  if (result.blocking.length) {
    console.error(
      `\n✗ ${result.blocking.length} fixable advisor${result.blocking.length === 1 ? "y" : "ies"} at ${BLOCKING_SEVERITY} or above. Run \`npm audit fix --omit=dev\` (or bump the package) — these are actionable today.\n`,
    );
    process.exit(1);
  }

  console.log(
    result.reported.length
      ? `\n✓ No fixable advisories at ${BLOCKING_SEVERITY} or above (${result.reported.length} reported above).`
      : "\n✓ No advisories in production dependencies.",
  );
}

// Importable for tests; only audits when run as the script.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
