/**
 * The card that names where a page's calls land, shared by the pages that
 * make them (the Test Lab, the API Explorer and Workflows) — lifted out of
 * app/dashboard/sandbox/page.tsx when the Explorer needed the same answer in
 * the same words rather than a second one of its own.
 *
 * The two sentences lost their em dashes on the way across: the house voice
 * has no dash in anything a user reads, and a string that moves into a new
 * file is a string that gets the rule applied to it.
 */

import Link from "next/link";
import { TEST_LAB_TARGET_LABELS, type TestLabTarget } from "@/lib/test-lab";

/**
 * Per-target paint: the dot, the border, and the two text colours. The card
 * surface of components/ui/environment-chip.tsx's hues, in the same family as
 * the chip each target wears beside the console, so the card and the chip
 * name one place in one colour. The sandbox was amber here until #270; the
 * reason it is green is written beside that table.
 */
export const TARGET_TONE: Record<
  TestLabTarget,
  { box: string; dot: string; title: string; detail: string }
> = {
  emulator: {
    box: "border-violet-900/50 bg-violet-950/20",
    dot: "bg-violet-400",
    title: "text-violet-300",
    detail: "text-violet-400/90",
  },
  sandbox: {
    box: "border-green-900/50 bg-green-950/20",
    dot: "bg-green-400",
    title: "text-green-300",
    detail: "text-green-400/90",
  },
};

/**
 * What the forms on the page are aimed at, named before anything is pressed —
 * the Test Lab's first acceptance criterion (#6) and the Explorer's too. One
 * card per target instead of the three per-mode banners the Test Lab used to
 * stack, so there is exactly one place that answers "where does this go".
 *
 * `proxyUrl` is the base URL the card hands the developer for their own app:
 * getProxyBaseUrl(), the value Connect shows as PAYPAL_API_BASE. It used to be
 * the emulator's direct route, which answers without recording, so an app
 * pointed at it left API Requests and Journeys empty (#1044). The page's own
 * calls are not given a URL: PayPal Emulator dials the emulator on its loopback
 * address, which is not one the developer should copy.
 *
 * `testId` is the caller's, because each page's specs look for their own
 * indicator: `test-lab-target` on the Test Lab, `explorer-target` on the
 * Explorer, `workflows-target` on the Workflows list and `workflow-target` on
 * one workflow's page.
 */
export function TargetIndicator({
  target,
  proxyUrl,
  testId,
}: {
  target: TestLabTarget;
  proxyUrl: string;
  testId: string;
}) {
  const tone = TARGET_TONE[target];
  return (
    <section
      data-testid={testId}
      aria-label="Action target"
      className={`flex items-start gap-3 rounded-lg border px-5 py-4 ${tone.box}`}
    >
      <span
        className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${tone.dot}`}
      />
      <div>
        <p className={`text-sm font-medium ${tone.title}`}>
          Target: {TEST_LAB_TARGET_LABELS[target]}
        </p>
        <p className={`mt-0.5 text-xs ${tone.detail}`}>
          {target === "emulator" ? (
            <>
              Every call on this page hits PayPal Emulator&apos;s built-in
              emulator. No PayPal account or internet needed: point your own app
              at <code className="font-mono text-violet-300">{proxyUrl}</code>,
              the base URL from{" "}
              <Link
                href="/dashboard/connect"
                className="underline underline-offset-2 hover:text-violet-200"
              >
                Connect
              </Link>
              , and every call it makes is recorded on API Requests.
            </>
          ) : (
            <>
              Calls go to PayPal&apos;s sandbox API with your sandbox
              credentials. Transactions are simulated, so no real money moves.
            </>
          )}
        </p>
      </div>
    </section>
  );
}
