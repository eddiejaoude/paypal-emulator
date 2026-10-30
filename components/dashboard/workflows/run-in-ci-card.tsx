import Link from "next/link";
import { CARD } from "@/components/ui/card";
import { SnippetCard } from "@/components/ui/snippet-card";

/**
 * Where the run route answers in a CI job: `npm start` serves the build on
 * this origin (package.json), as the Run in CI guide starts it.
 */
const CI_ORIGIN = "http://127.0.0.1:2999";

/**
 * The CI step for one saved workflow (#1254): a call to the headless run
 * route (app/api/paypal-emulator/workflows/run), piped to `jq -e`, which
 * prints the result (or the route's refusal) and exits non-zero unless the
 * last value it prints, `.status == "passed"`, is true. With no answer at
 * all (nothing listening) `jq -e` exits 4, so an emulator that never started
 * fails the step too.
 */
export function ciRunSnippet(workflowId: string): string {
  return [
    `curl -sS -X POST ${CI_ORIGIN}/api/paypal-emulator/workflows/run \\`,
    "  -H 'content-type: application/json' \\",
    `  -d '{"workflowId":"${workflowId}"}' \\`,
    `  | jq -e '., .status == "passed"'`,
  ].join("\n");
}

/**
 * The hand-off from a workflow built in the dashboard to the developer's own
 * CI (#1254). A workflow `headlessRefusal` refuses gets that refusal in the
 * same words and no snippet: the route would answer 422, so a snippet would
 * only ever fail.
 */
export function RunInCiCard({
  workflowId,
  refusal,
}: {
  workflowId: string;
  /** `headlessRefusal(workflow)`: why it cannot run headlessly, or null. */
  refusal: string | null;
}) {
  return (
    <section aria-labelledby="run-in-ci-heading" className={CARD}>
      <h2
        id="run-in-ci-heading"
        className="text-base font-semibold text-zinc-100"
      >
        Run in CI
      </h2>
      {refusal ? (
        <div className="mt-1 max-w-3xl text-sm text-zinc-300">
          <p className="font-medium text-amber-300">
            This workflow cannot run in CI.
          </p>
          <p className="mt-1">{refusal}</p>
        </div>
      ) : (
        <div className="mt-1 flex max-w-3xl flex-col gap-3">
          <p className="text-xs text-zinc-400">
            A CI job can run this workflow without the dashboard. Start PayPal
            Emulator in the job, then add this step. It prints the result and
            exits non-zero unless the run passed.
          </p>
          <SnippetCard
            code={ciRunSnippet(workflowId)}
            label="CI step"
            lang="bash"
            copyAriaLabel="Copy CI step"
          />
          <p className="text-xs text-zinc-400">
            The route reads the definition from the data directory of the PayPal
            Emulator the job started, so first save the text from{" "}
            <strong className="font-semibold text-zinc-300">
              Copy definition
            </strong>{" "}
            below as{" "}
            <code className="font-mono text-zinc-300">
              workflows/{workflowId}.json
            </code>{" "}
            in that directory (
            <code className="font-mono text-zinc-300">
              PAYPAL_EMULATOR_DATA_DIR
            </code>
            , or{" "}
            <code className="font-mono text-zinc-300">.paypal-emulator</code> in
            the clone when it is not set).
          </p>
          <p className="text-xs text-zinc-400">
            With the Run in CI guide&apos;s script, commit the definition as{" "}
            <code className="font-mono text-zinc-300">
              flows/{workflowId}.json
            </code>{" "}
            and add{" "}
            <code className="font-mono text-zinc-300">{workflowId}</code> to{" "}
            <code className="font-mono text-zinc-300">WORKFLOWS</code> instead:
            it copies the file in and runs this step for you, on its{" "}
            <code className="font-mono text-zinc-300">EMULATOR_PORT</code>. If
            your job serves PayPal Emulator on a port other than 2999 any other
            way, change the port in the step to match.
          </p>
        </div>
      )}
      <p className="mt-3 text-xs text-zinc-400">
        <Link
          href="/docs/guides/run-in-ci"
          className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          Read the Run in CI guide
        </Link>{" "}
        for starting PayPal Emulator in a job, waiting until it is ready, and
        keeping what failed.
      </p>
    </section>
  );
}
