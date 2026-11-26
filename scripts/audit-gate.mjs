#!/usr/bin/env node
/**
 * audit-gate — `npm audit` for the dependencies PayPal Emulator and its example
 * apps actually ship.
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
 * `high` is the blocking threshold because PayPal Emulator is a loopback-only developer
 * tool with no multi-tenant surface: a moderate advisory is worth a warning and
 * a dependabot PR, not a merge block. Anything high or critical WITH a fix is
 * a one-line lockfile change and stays a hard failure.
 *
 * The advisory database itself is a third-party service, and it does go down:
 * this repo's own CI has seen `503 Service Unavailable` from
 * /-/npm/v1/security/advisories/bulk after npm exhausted its retries. An
 * outage says nothing about our dependencies, so making it a merge blocker is
 * the same mistake as blocking on an unfixable advisory. The report is
 * attempted twice and, if the data cannot be had, the step warns loudly (log
 * annotation + step summary) and passes — the next run, and the weekly
 * dependabot PR, audit again.
 *
 * PayPal Emulator at the repository root is audited, and so is every example
 * app in EXAMPLES (scripts/example-gate.mjs, the one list of them), each from
 * its own lockfile (AUDITED_PACKAGES): examples/nextjs-checkout,
 * examples/nextjs-login (#983) and examples/nextjs-subscriptions (#1227)
 * today. Each example has its own package.json and package-lock.json and is
 * what a developer following its README installs. The checkout demo once sat
 * on a next release with a critical advisory after PayPal Emulator had moved
 * off it, because nothing audited it (#833). Every line and step-summary
 * section names the package it is about.
 *
 * npm audit reads package-lock.json, never node_modules (measured with npm
 * 11.19.1: a directory with a lockfile and no node_modules audits normally,
 * one with node_modules and no lockfile fails ENOLOCK). So a package with no
 * node_modules is still audited, and the run says so; a package with no
 * lockfile cannot be audited at all, and that fails the run rather than
 * passing as if it were clean.
 *
 * Exit codes: 0 clean, all-reported, or advisory data unavailable; 1 fixable
 * advisories at high or above in any audited package, or an audited package
 * with no package-lock.json (the only things a branch can act on).
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXAMPLES } from "./example-gate.mjs";

/** npm's severity ladder, weakest first. */
const SEVERITY_ORDER = ["info", "low", "moderate", "high", "critical"];

/** Severity at and above which a *fixable* advisory fails the run. */
export const BLOCKING_SEVERITY = "high";

/**
 * The packages audited, relative to the directory the gate runs in (the
 * repository root under `npm run audit:prod`): the root, then every example.
 */
const AUDITED_PACKAGES = [".", ...EXAMPLES.map((example) => example.dir)];

/** How output names a package: its path, or what "." means. */
const packageLabel = (dir) => (dir === "." ? "repository root" : dir);

/** One step-summary section per package, every one headed the same way. */
const summaryHeading = (label) =>
  `## npm audit (production dependencies): ${label}`;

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
 * @property {string | null | undefined} range  vulnerable version range, as
 *                                        npm reports it (see rangeLabel)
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
      range: v.range,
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

/**
 * What the "Vulnerable range" cell says. A dash is never a value (#460), and
 * an empty cell has two causes that mean different things:
 *
 *   - `range` absent: the report did not say, so the range is unknown.
 *   - `range` is "": npm 11 (@npmcli/arborist lib/vuln.js `simpleRange`)
 *     narrows the advisory's range with semver's `simplifyRange` over the
 *     package's published versions, and that answers "" when none of them
 *     falls inside it (semver ranges/simplify.js; measured with npm 11.19.1:
 *     `simplify(["1.0.0", "1.1.0"], ">=3.0.0")` is "").
 *
 * An advisory that publishes no range at all is not either of these: npm
 * reads it as `*` (@npmcli/metavuln-calculator lib/advisory.js), which the
 * cell already prints as itself.
 *
 * @param {string | null | undefined} range
 * @returns {string}
 */
const rangeLabel = (range) =>
  range == null ? "unknown" : range === "" ? "no published version" : range;

/**
 * One markdown table row per advisory. The range is escaped because
 * simplifyRange joins alternatives with ` || ` (`<=4.1.1 || 5.0.0 - 5.0.3`),
 * and an unescaped pipe would split the GFM cell.
 */
const row = (a) =>
  `| \`${a.name}\` | ${a.severity} | ${rangeLabel(a.range).replaceAll("|", "\\|")} | ${a.fixHint} |`;

export function summarize({ blocking, reported }, label) {
  const lines = [];
  lines.push(summaryHeading(label), "");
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
          `Blocking: fixable, severity >= ${BLOCKING_SEVERITY}`,
          blocking,
        ),
      );
    if (reported.length)
      lines.push(
        ...table("Reported only: no published fix, or below high", reported),
      );
  }
  return lines.join("\n");
}

/**
 * Why the advisory data could not be read, or null when `report` is usable.
 * npm answers a registry failure with an `error` object whose `summary` is
 * often empty and a top-level `message` that says what actually happened.
 *
 * @param {{ error?: { summary?: string, detail?: string, code?: string }, message?: string, vulnerabilities?: Record<string, Record<string, unknown>> } | null} report
 * @returns {string | null}
 */
export function unavailableReason(report) {
  if (!report) return "npm audit produced no JSON";
  if (!report.error) return null;
  return (
    report.error.summary ||
    report.error.detail ||
    report.message ||
    report.error.code ||
    "unknown registry error"
  );
}

/** Run `npm audit --json` once in `cwd`; returns the parsed report. */
function runAudit(cwd) {
  const audit = spawnSync(
    "npm",
    [
      "audit",
      "--omit=dev",
      "--json",
      "--audit-level=info",
      // npm's default is 3 retries with a 60s cap each, so a dead advisory
      // endpoint costs five minutes of a runner before it gives up.
      "--fetch-retries=1",
      "--fetch-timeout=60000",
    ],
    { cwd, encoding: "utf8", shell: process.platform === "win32" },
  );
  try {
    return JSON.parse(audit.stdout);
  } catch {
    return { error: { summary: "", detail: audit.stderr?.trim() || "" } };
  }
}

/** A warning: an Actions annotation on CI, a marked line locally. */
const warn = (message) =>
  console.log(
    process.env.GITHUB_ACTIONS ? `::warning::${message}` : `  ⚠ ${message}`,
  );

const appendSummary = (markdown) => {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
};

/**
 * Audit one package and print what was found, each line naming the package.
 *
 * @param {string} dir  package directory, relative to the working directory
 * @returns {"pass" | "unavailable" | "blocking" | "no-lockfile"}
 */
function auditPackage(dir) {
  const label = packageLabel(dir);
  const where = dir === "." ? "the repository root" : dir;
  const cwd = resolve(dir);
  console.log(`\nnpm audit --omit=dev: ${label}`);

  if (!existsSync(join(cwd, "package-lock.json"))) {
    console.error(
      `  ✗ ${label} has no package-lock.json, so npm audit has nothing to read and its production dependencies were NOT audited. Restore the committed lockfile, or run \`npm install --package-lock-only\` in ${where}.`,
    );
    appendSummary(
      `${summaryHeading(label)}\n\n✗ Not audited: no package-lock.json.\n`,
    );
    return "no-lockfile";
  }
  if (!existsSync(join(cwd, "node_modules"))) {
    console.log(
      `  ${label} has no node_modules. npm audit reads package-lock.json, so this audits what \`npm ci\` in ${where} would install.`,
    );
  }

  let report = runAudit(cwd);
  let unavailable = unavailableReason(report);
  if (unavailable) {
    // One more try: the endpoint's failures are usually transient 503s.
    report = runAudit(cwd);
    unavailable = unavailableReason(report);
  }

  if (unavailable) {
    warn(
      `npm audit could not read the advisory database for ${label}: ${unavailable}. Its production dependencies were NOT audited in this run.`,
    );
    appendSummary(
      `${summaryHeading(label)}\n\n⚠ Not audited: ${unavailable}\n\nThe advisory endpoint is a third-party service; an outage is not evidence about this repo's dependencies, so it warns instead of blocking. The next run and the weekly dependabot PR audit again.\n`,
    );
    // Deliberately not a failure — see the header comment. Not a pass either:
    // main() names it apart from the packages that really were audited.
    return "unavailable";
  }

  const result = classifyAdvisories(report);

  for (const a of result.reported) {
    warn(
      `npm audit: ${label}: ${a.name} ${a.severity}, ${a.fix ? a.fixHint : a.why}; reported, not blocking`,
    );
  }
  for (const a of result.blocking) {
    console.error(`  ✗ ${label}: ${a.name} ${a.severity}, fix: ${a.fixHint}`);
  }

  appendSummary(summarize(result, label));

  if (result.blocking.length) {
    console.error(
      `  ✗ ${label}: ${result.blocking.length} fixable advisor${result.blocking.length === 1 ? "y" : "ies"} at ${BLOCKING_SEVERITY} or above. Run \`npm audit fix --omit=dev\` in ${where} (or bump the package): these are actionable today.`,
    );
    return "blocking";
  }

  console.log(
    result.reported.length
      ? `  ✓ ${label}: no fixable advisories at ${BLOCKING_SEVERITY} or above (${result.reported.length} reported above).`
      : `  ✓ ${label}: no advisories in production dependencies.`,
  );
  return "pass";
}

function main() {
  // Every package is audited even after one fails, so a single run lists
  // everything a branch has to fix.
  const outcomes = AUDITED_PACKAGES.map((dir) => ({
    label: packageLabel(dir),
    status: auditPackage(dir),
  }));
  const named = (...statuses) =>
    outcomes
      .filter((o) => statuses.includes(o.status))
      .map((o) => o.label)
      .join(", ");
  const passed = named("pass");
  const unaudited = named("unavailable");
  const failed = named("blocking", "no-lockfile");

  console.log("");
  if (passed) console.log(`✓ npm audit gate passed for: ${passed}.`);
  if (unaudited)
    warn(`Not audited (advisory database unavailable): ${unaudited}.`);
  if (failed) {
    console.error(`✗ npm audit gate failed for: ${failed}.\n`);
    process.exit(1);
  }
}

// Importable for tests; only audits when run as the script.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
