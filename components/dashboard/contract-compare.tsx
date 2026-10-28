import { Fragment } from "react";
import type { ApiLogEntry } from "@/lib/api-log-store";
import {
  CHANGE_LABELS,
  CLASSIFICATION_LABELS,
  CLASSIFICATION_ORDER,
  commitUrl,
  issueUrl,
  MAX_CHANGES,
  NORMALISED_VALUES,
  REFUSAL_LABELS,
  type Classification,
  type ClassifiedChange,
  type Comparison,
  type ComparisonResult,
  type Refusal,
  type SandboxVerdict,
} from "@/lib/emulator/contract-compare";
import type { MatrixRow } from "@/lib/emulator/compatibility-matrix";
import { fmtIsoLondon, httpStatusClass } from "@/lib/format";
import {
  COMPARE_WITH_EMULATOR_HREF,
  compareWithEmulatorHref,
  RESOURCE_KIND_LABELS,
  type ResourceRef,
} from "@/lib/request-correlation";
import { methodStyle } from "@/components/dashboard/request-styles";
import { EnvironmentChip } from "@/components/ui/environment-chip";
import { chipStyles, type ChipHue } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CARD } from "@/components/ui/card";
import { EmptyRow } from "@/components/ui/empty-state";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * The sandbox comparison page's body (app/dashboard/requests/compare): pick a
 * sandbox answer, pick the emulator's answer to the same operation, read the
 * classified differences and the evidence behind each.
 *
 * Server-rendered and link-driven: every choice is a link carrying the two
 * recording ids, so a comparison has a URL, the browser's back button undoes
 * a choice, and nothing here needs client JavaScript. Every word a cell
 * prints comes from lib/emulator/contract-compare.ts, which the unit tests
 * hold, so the page and the tests cannot describe two different rules.
 */

export interface SandboxCandidate {
  log: ApiLogEntry;
  verdict: SandboxVerdict;
}

export interface CompareSide {
  log: ApiLogEntry;
  refs: readonly ResourceRef[];
}

const CLASSIFICATION_HUES: Record<Classification, ChipHue> = {
  new: "failed",
  unavailable: "unknown",
  known: "waiting",
  documented: "settled",
};

const SOURCE_LABELS: Record<string, string> = {
  sandbox: "PayPal sandbox",
  cassette: "Sandbox, replayed from a cassette",
  emulator: "Emulator",
};

const LINK = "text-blue-400 hover:text-blue-300";
const EXTERNAL =
  "text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500";

/**
 * Text with every `#123` it cites linked to that issue: the notes and the
 * measurements name the issue that measured them, and that link is how a
 * reader gets from a classification to the evidence behind it.
 */
function WithIssueLinks({ text }: { text: string }) {
  const parts = text.split(/(#\d+)/);
  return (
    <>
      {parts.map((part, index) => {
        const issue = /^#(\d+)$/.exec(part)?.[1];
        return issue === undefined ? (
          <Fragment key={index}>{part}</Fragment>
        ) : (
          <a
            key={index}
            href={issueUrl(Number(issue))}
            target="_blank"
            rel="noreferrer"
            aria-label={`Issue ${issue} on GitHub`}
            className={EXTERNAL}
          >
            {part}
          </a>
        );
      })}
    </>
  );
}

function Call({ log }: { log: ApiLogEntry }) {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
      <span
        className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${methodStyle(log.method)}`}
      >
        {log.method}
      </span>
      <span className="font-mono text-xs break-all text-zinc-300">
        {log.path}
      </span>
    </span>
  );
}

function Source({ target }: { target: string }) {
  return (
    <EnvironmentChip target={target}>
      {SOURCE_LABELS[target] ?? target}
    </EnvironmentChip>
  );
}

function RefusalNotice({ refusal }: { refusal: Refusal }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-amber-900/50 bg-amber-950/30 p-3 text-sm"
    >
      <p className="font-medium text-amber-300">
        {REFUSAL_LABELS[refusal.kind]}
      </p>
      <p className="mt-1 text-zinc-300">{refusal.reason}</p>
    </div>
  );
}

const TH =
  "border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400";
const TD = "border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs";

// ─── Step 1: the sandbox answer ──────────────────────────────────────────────

function SandboxStep({
  hasSandboxProfile,
  candidateLimit,
  candidates,
}: {
  hasSandboxProfile: boolean;
  candidateLimit: number;
  candidates: readonly SandboxCandidate[];
}) {
  return (
    <div>
      <h2
        id="compare-step-sandbox"
        className="text-sm font-semibold text-zinc-100"
      >
        1. Choose a sandbox answer
      </h2>
      <p className="mt-1 text-xs text-zinc-400">
        Calls PayPal Emulator forwarded to PayPal&apos;s sandbox, and cassette
        replays of a sandbox session, from the newest {candidateLimit} sandbox
        calls and the newest {candidateLimit} offline calls. The newest{" "}
        {candidateLimit} of those are listed. A call that cannot be compared
        says why.
      </p>
      <div
        role="region"
        aria-labelledby="compare-step-sandbox"
        tabIndex={0}
        className="mt-3 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
      >
        <table className="w-full min-w-[44rem] text-sm">
          <thead className="bg-zinc-900">
            <tr>
              <th scope="col" className={TH}>
                Call
              </th>
              <th scope="col" className={TH}>
                Status
              </th>
              <th scope="col" className={TH}>
                Source
              </th>
              <th scope="col" className={TH}>
                Recorded
              </th>
              <th scope="col" className={TH}>
                Comparison
              </th>
            </tr>
          </thead>
          <tbody>
            {candidates.length === 0 && (
              <EmptyRow
                colSpan={5}
                message={
                  hasSandboxProfile
                    ? "No sandbox answer recorded yet."
                    : "PayPal Emulator has no sandbox profile, so it has no sandbox answers."
                }
                hint={
                  hasSandboxProfile ? (
                    "Switch PayPal Emulator to the sandbox with the API target control, make the call through the proxy, then come back."
                  ) : (
                    <ButtonLink
                      href="/dashboard/settings"
                      variant="link"
                      className={LINK}
                    >
                      Add sandbox credentials in Settings
                    </ButtonLink>
                  )
                }
              />
            )}
            {candidates.map(({ log, verdict }) => (
              <tr key={`${log.target}-${log.id}`}>
                <td className={TD}>
                  <Call log={log} />
                </td>
                <td
                  className={`${TD} font-mono ${httpStatusClass(log.status)}`}
                >
                  {log.status}
                </td>
                <td className={TD}>
                  <Source target={log.target} />
                </td>
                <td className={`${TD} whitespace-nowrap text-zinc-400`}>
                  {fmtIsoLondon(log.createdAt)}
                </td>
                <td className={`${TD} text-zinc-400`}>
                  {verdict.ok ? (
                    <ButtonLink
                      href={compareWithEmulatorHref(log.id)}
                      variant="link"
                      className={LINK}
                      aria-label={`Compare with the emulator: ${log.method} ${log.path}`}
                    >
                      Compare with the emulator
                    </ButtonLink>
                  ) : (
                    <>
                      <span className="font-medium text-zinc-300">
                        {REFUSAL_LABELS[verdict.refusal.kind]}:
                      </span>{" "}
                      {verdict.refusal.reason}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Step 2: the emulator answer ─────────────────────────────────────────────

function EmulatorStep({
  row,
  sandboxId,
  candidateLimit,
  candidates,
}: {
  row: MatrixRow;
  sandboxId: string;
  candidateLimit: number;
  candidates: readonly ApiLogEntry[];
}) {
  return (
    <div>
      <h2
        id="compare-step-emulator"
        className="text-sm font-semibold text-zinc-100"
      >
        2. Choose the emulator&apos;s answer to{" "}
        <code className="font-mono">{row.operation}</code>
      </h2>
      <p className="mt-1 text-xs text-zinc-400">
        Offline calls to the same operation, from the newest {candidateLimit}{" "}
        offline calls. Their ids are the emulator&apos;s own.
      </p>
      <div
        role="region"
        aria-labelledby="compare-step-emulator"
        tabIndex={0}
        className="mt-3 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
      >
        <table className="w-full min-w-[40rem] text-sm">
          <thead className="bg-zinc-900">
            <tr>
              <th scope="col" className={TH}>
                Call
              </th>
              <th scope="col" className={TH}>
                Status
              </th>
              <th scope="col" className={TH}>
                Recorded
              </th>
              <th scope="col" className={TH}>
                Comparison
              </th>
            </tr>
          </thead>
          <tbody>
            {candidates.length === 0 && (
              <EmptyRow
                colSpan={4}
                message={`The emulator has not answered ${row.operation} yet.`}
                hint="Switch PayPal Emulator to offline with the API target control, make the same call through the proxy, then come back to this page."
              />
            )}
            {candidates.map((log) => (
              <tr key={log.id}>
                <td className={TD}>
                  <Call log={log} />
                </td>
                <td
                  className={`${TD} font-mono ${httpStatusClass(log.status)}`}
                >
                  {log.status}
                </td>
                <td className={`${TD} whitespace-nowrap text-zinc-400`}>
                  {fmtIsoLondon(log.createdAt)}
                </td>
                <td className={TD}>
                  <ButtonLink
                    href={compareWithEmulatorHref(sandboxId, log.id)}
                    variant="link"
                    className={LINK}
                    aria-label={`Compare these two: the emulator's ${log.method} ${log.path}`}
                  >
                    Compare these two
                  </ButtonLink>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── The two answers, side by side ───────────────────────────────────────────

function SideCard({
  heading,
  side,
  changeHref,
  changeLabel,
}: {
  heading: string;
  side: CompareSide;
  changeHref: string;
  changeLabel: string;
}) {
  const { log, refs } = side;
  return (
    <Card className="min-w-0 flex-1">
      <SectionLabel as="h3">{heading}</SectionLabel>
      <div className="mt-2 space-y-1.5 text-xs text-zinc-400">
        <p>
          <Call log={log} />
        </p>
        <p>
          <span className={`font-mono ${httpStatusClass(log.status)}`}>
            {log.status}
          </span>{" "}
          · <Source target={log.target} /> · recorded{" "}
          {fmtIsoLondon(log.createdAt)}
        </p>
        <div>
          <p className="text-zinc-300">Resource ids in this call</p>
          {refs.length === 0 ? (
            <p>
              No resource id appears in this call&apos;s path or response body.
            </p>
          ) : (
            <ul className="mt-0.5 space-y-0.5">
              {refs.map((ref) => (
                <li key={`${ref.kind}-${ref.id}`}>
                  {RESOURCE_KIND_LABELS[ref.kind]}{" "}
                  <span className="font-mono break-all text-zinc-300">
                    {ref.id}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <ButtonLink href={changeHref} variant="link" className={LINK}>
          {changeLabel}
        </ButtonLink>
      </div>
    </Card>
  );
}

// ─── Step 3: the differences ─────────────────────────────────────────────────

function ClassificationChip({ value }: { value: Classification }) {
  return (
    <span
      className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${chipStyles[CLASSIFICATION_HUES[value]]}`}
    >
      {CLASSIFICATION_LABELS[value]}
    </span>
  );
}

function Why({ change }: { change: ClassifiedChange }) {
  return (
    <div className="space-y-1">
      <p>
        <WithIssueLinks text={change.reason} />
      </p>
      {change.record && (
        <p className="text-zinc-400">
          Recorded in lib/emulator/known-drift.ts for the contract step &ldquo;
          {change.record.step}&rdquo; ({change.record.scenario}).
        </p>
      )}
      {change.recordedElsewhere && (
        <p className="text-zinc-400">
          A recorded difference on {change.recordedElsewhere.entry.field}{" "}
          describes other values, so it does not account for this one: sandbox{" "}
          <code className="font-mono">
            {change.recordedElsewhere.entry.sandbox}
          </code>
          , emulator{" "}
          <code className="font-mono">
            {change.recordedElsewhere.entry.emulator}
          </code>{" "}
          (contract step &ldquo;{change.recordedElsewhere.record.step}&rdquo;).
        </p>
      )}
    </div>
  );
}

function Value({ value }: { value: string | null }) {
  return value === null ? (
    <span className="text-zinc-400">not sent</span>
  ) : (
    <code className="font-mono break-words text-zinc-300">{value}</code>
  );
}

function Summary({ comparison }: { comparison: Comparison }) {
  const total = CLASSIFICATION_ORDER.reduce(
    (sum, value) => sum + comparison.counts[value],
    0,
  );
  if (total === 0) {
    return (
      <p className="text-sm text-zinc-300">
        After normalization the two answers agree on every field, the HTTP
        status included.
      </p>
    );
  }
  const parts = CLASSIFICATION_ORDER.filter(
    (value) => comparison.counts[value] > 0,
  ).map(
    (value) =>
      `${comparison.counts[value]} ${CLASSIFICATION_LABELS[value].toLowerCase()}`,
  );
  return (
    <p className="text-sm text-zinc-300">
      {total === 1 ? "1 difference" : `${total} differences`}:{" "}
      {parts.join(", ")}.
    </p>
  );
}

function Differences({ comparison }: { comparison: Comparison }) {
  if (comparison.changes.length === 0) return null;
  const ordered = [...comparison.changes].sort(
    (a, b) =>
      CLASSIFICATION_ORDER.indexOf(a.classification) -
      CLASSIFICATION_ORDER.indexOf(b.classification),
  );
  return (
    <div
      role="region"
      aria-labelledby="compare-differences"
      tabIndex={0}
      className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
    >
      <table
        className="w-full min-w-[56rem] text-sm"
        aria-labelledby="compare-differences"
      >
        <thead className="bg-zinc-900">
          <tr>
            <th scope="col" className={TH}>
              Field
            </th>
            <th scope="col" className={TH}>
              Change
            </th>
            <th scope="col" className={TH}>
              Sandbox
            </th>
            <th scope="col" className={TH}>
              Emulator
            </th>
            <th scope="col" className={TH}>
              Classification
            </th>
            <th scope="col" className={TH}>
              Why
            </th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((change) => (
            <tr key={`${change.path}-${change.change}`}>
              <th
                scope="row"
                className={`${TD} text-left font-mono font-normal break-all text-zinc-200`}
              >
                {change.path}
              </th>
              <td className={`${TD} whitespace-nowrap text-zinc-300`}>
                {CHANGE_LABELS[change.change]}
              </td>
              <td className={TD}>
                <Value value={change.sandbox} />
              </td>
              <td className={TD}>
                <Value value={change.emulator} />
              </td>
              <td className={TD}>
                <ClassificationChip value={change.classification} />
              </td>
              <td className={`${TD} max-w-md text-zinc-300`}>
                <Why change={change} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {comparison.unlisted > 0 && (
        <p className="border-t border-zinc-800 px-4 py-2.5 text-xs text-zinc-400">
          The first {MAX_CHANGES} differences are listed; {comparison.unlisted}{" "}
          more were found and are counted above.
        </p>
      )}
    </div>
  );
}

function Evidence({ comparison }: { comparison: Comparison }) {
  const { evidence } = comparison;
  const { measurement } = evidence;
  return (
    <section aria-labelledby="compare-evidence" className={CARD}>
      <h3 id="compare-evidence" className="text-sm font-semibold text-zinc-100">
        Evidence for <code className="font-mono">{evidence.operation}</code>
      </h3>
      <dl className="mt-3 space-y-3 text-xs">
        <div>
          <dt className="font-medium text-zinc-300">PayPal OpenAPI source</dt>
          <dd className="mt-0.5 text-zinc-400">
            {evidence.openapi === null ? (
              "PayPal publishes no OpenAPI document for this operation among the ones PayPal Emulator vendors."
            ) : (
              <>
                <a
                  href={evidence.openapi.url}
                  target="_blank"
                  rel="noreferrer"
                  className={EXTERNAL}
                >
                  {evidence.openapi.document}
                </a>{" "}
                in paypal/paypal-rest-api-specifications, pinned at commit{" "}
                <span className="font-mono">
                  {evidence.openapi.commit.slice(0, 7)}
                </span>
                .
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-300">
            Last contract measurement
          </dt>
          <dd className="mt-0.5 text-zinc-400">
            {measurement.kind === "compared" ? (
              <>
                Measured on{" "}
                <time dateTime={measurement.date}>{measurement.date}</time> at
                commit{" "}
                <a
                  href={commitUrl(measurement.commit)}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Commit ${measurement.commit} on GitHub`}
                  className={`${EXTERNAL} font-mono`}
                >
                  {measurement.commit}
                </a>
                : <WithIssueLinks text={measurement.what} />.
              </>
            ) : (
              <>
                Not verified: no credentialed contract run has compared this
                operation with the sandbox.
                {measurement.why !== null && (
                  <>
                    {" "}
                    <WithIssueLinks text={measurement.why} />.
                  </>
                )}
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-300">Contract scenarios</dt>
          <dd className="mt-0.5 text-zinc-400">
            {evidence.scenarios.length === 0
              ? "No contract scenario calls this operation."
              : evidence.scenarios.join("; ")}
            . Recorded differences live in lib/emulator/known-drift.ts, the file
            the contract suite fails against.
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-300">
            Documented intentional differences
          </dt>
          <dd className="mt-0.5 text-zinc-400">
            {evidence.documented.length === 0 ? (
              "The compatibility matrix documents none for this operation."
            ) : (
              <ul className="list-disc space-y-0.5 pl-4">
                {evidence.documented.map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
            )}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-300">
            Normalized before comparing
          </dt>
          <dd className="mt-0.5 text-zinc-400">
            <ul className="list-disc space-y-0.5 pl-4">
              {NORMALISED_VALUES.map((sentence) => (
                <li key={sentence}>{sentence}</li>
              ))}
            </ul>
          </dd>
        </div>
      </dl>
      <p className="mt-3 text-xs text-zinc-400">
        <ButtonLink href="/docs/compatibility" variant="link" className={LINK}>
          Open the compatibility matrix
        </ButtonLink>
      </p>
    </section>
  );
}

// ─── The page body ───────────────────────────────────────────────────────────

export function ContractComparison({
  hasSandboxProfile,
  candidateLimit,
  candidates,
  sandboxId,
  sandbox,
  sandboxVerdict,
  emulatorId,
  emulator,
  emulatorCandidates,
  result,
}: {
  hasSandboxProfile: boolean;
  candidateLimit: number;
  candidates: readonly SandboxCandidate[];
  sandboxId: string | undefined;
  sandbox: CompareSide | undefined;
  sandboxVerdict: SandboxVerdict | undefined;
  emulatorId: string | undefined;
  emulator: CompareSide | undefined;
  emulatorCandidates: readonly ApiLogEntry[];
  result: ComparisonResult | undefined;
}) {
  if (sandboxId === undefined) {
    return (
      <SandboxStep
        hasSandboxProfile={hasSandboxProfile}
        candidateLimit={candidateLimit}
        candidates={candidates}
      />
    );
  }

  if (sandbox === undefined || sandboxVerdict === undefined) {
    return (
      <Card>
        <p className="text-sm text-zinc-300" role="status">
          No recorded call has the id{" "}
          <span className="font-mono break-all">{sandboxId}</span>. It aged out
          of the newest 500 PayPal Emulator keeps, or the link is from another
          PayPal Emulator.
        </p>
        <ButtonLink
          href={COMPARE_WITH_EMULATOR_HREF}
          variant="link"
          className={`${LINK} mt-2 text-xs`}
        >
          Choose a sandbox answer
        </ButtonLink>
      </Card>
    );
  }

  const chooseAgain = (
    <ButtonLink
      href={COMPARE_WITH_EMULATOR_HREF}
      variant="link"
      className={`${LINK} text-xs`}
    >
      Choose a different sandbox answer
    </ButtonLink>
  );

  if (!sandboxVerdict.ok) {
    return (
      <div className="flex flex-col gap-3">
        <Card>
          <Call log={sandbox.log} />
          <div className="mt-3">
            <RefusalNotice refusal={sandboxVerdict.refusal} />
          </div>
          <p className="mt-3">{chooseAgain}</p>
        </Card>
      </div>
    );
  }

  if (emulatorId === undefined || result === undefined) {
    return (
      <div className="flex flex-col gap-6">
        <SideCard
          heading="Sandbox answer"
          side={sandbox}
          changeHref={COMPARE_WITH_EMULATOR_HREF}
          changeLabel="Choose a different sandbox answer"
        />
        {emulatorId !== undefined && (
          <Card>
            <p className="text-sm text-zinc-300" role="status">
              No emulator recording has the id{" "}
              <span className="font-mono break-all">{emulatorId}</span>. It aged
              out of the newest 500 PayPal Emulator keeps, or the link is from
              another PayPal Emulator.
            </p>
          </Card>
        )}
        <EmulatorStep
          row={sandboxVerdict.row}
          sandboxId={sandbox.log.id}
          candidateLimit={candidateLimit}
          candidates={emulatorCandidates}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="compare-sides">
        <h2 id="compare-sides" className="text-sm font-semibold text-zinc-100">
          Two answers from two different targets
        </h2>
        <p className="mt-1 text-xs text-zinc-400">
          These are different resources: the sandbox&apos;s ids belong to your
          sandbox account and the emulator&apos;s to PayPal Emulator. They are
          compared by shape only, and neither is treated as the other.
        </p>
        <div className="mt-3 flex flex-col gap-3 md:flex-row">
          <SideCard
            heading="Sandbox answer"
            side={sandbox}
            changeHref={COMPARE_WITH_EMULATOR_HREF}
            changeLabel="Choose a different sandbox answer"
          />
          {emulator !== undefined && (
            <SideCard
              heading="Emulator answer"
              side={emulator}
              changeHref={compareWithEmulatorHref(sandbox.log.id)}
              changeLabel="Choose a different emulator answer"
            />
          )}
        </div>
      </section>

      {!result.ok ? (
        <RefusalNotice refusal={result.refusal} />
      ) : (
        <div className="flex flex-col gap-3">
          <h2
            id="compare-differences"
            className="text-sm font-semibold text-zinc-100"
          >
            Differences after normalization
          </h2>
          <p className="text-xs text-zinc-400">
            Read with the sandbox as the baseline: added means only the emulator
            sends the field, removed means only the sandbox does.
          </p>
          <div role="status">
            <Summary comparison={result.comparison} />
          </div>
          <Differences comparison={result.comparison} />
          <Evidence comparison={result.comparison} />
        </div>
      )}
    </div>
  );
}
