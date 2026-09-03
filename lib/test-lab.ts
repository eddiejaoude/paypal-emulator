/**
 * What the Test Lab (`/dashboard/sandbox`) is aimed at, and whether it may
 * write there.
 *
 * The page is one form after another that POSTs somewhere real, so "where do
 * these calls land" is the first thing it has to answer — and answering it
 * needs both halves of Studio's mode: the configured PayPal environment and
 * whether the process resolved to the offline emulator.
 *
 * Deliberately a pure module with no `process.env` access and no
 * `server-only` import: the page resolves the answer on the SERVER and hands
 * it down as props, the client component only renders it, and the unit test
 * can exercise the whole matrix without a database. Nothing here may be
 * re-derived in the browser — a browser-derived write gate is a suggestion,
 * not a gate (see lib/env.ts `assertLiveMutationAllowed`, which is the one
 * that actually stops the request).
 */

import type { PayPalEnvironment } from "@/types";

/** Where a Test Lab action's HTTP call actually goes. */
export type TestLabTarget = "emulator" | "sandbox" | "live";

/** The name every surface uses for a target — page, console, docs, tests. */
export const TEST_LAB_TARGET_LABELS: Record<TestLabTarget, string> = {
  emulator: "Offline Emulator",
  sandbox: "PayPal Sandbox",
  live: "PayPal Live",
};

export interface TestLabMode {
  target: TestLabTarget;
  /**
   * Whether this process may write to the live PayPal API: live target AND
   * the server-side STUDIO_ALLOW_LIVE opt-in. False for every other target —
   * it is a statement about live writes, not about writes in general.
   */
  liveWritesAllowed: boolean;
}

export interface TestLabModeInput {
  /** `getEnvironment()` — the configured PAYPAL_ENVIRONMENT, sandbox default. */
  environment: PayPalEnvironment;
  /** `await isOffline()` — whether Studio resolved onto its own emulator. */
  offline: boolean;
  /** `liveWritesEnabled()` — the STUDIO_ALLOW_LIVE opt-in, server-read only. */
  allowLive: boolean;
}

/**
 * Resolve the target and the live-write permission from Studio's mode.
 *
 * `PAYPAL_ENVIRONMENT=live` wins over the offline resolution on purpose. A
 * live-configured process that is only parked offline because a credential is
 * missing is one pasted secret away from moving real money, and a page that
 * calls itself "Offline Emulator" until that moment trains the developer to
 * stop reading it. Live is named as the target, and the writes stay refused
 * until the operator opts in.
 */
export function resolveTestLabMode({
  environment,
  offline,
  allowLive,
}: TestLabModeInput): TestLabMode {
  const target: TestLabTarget =
    environment === "live" ? "live" : offline ? "emulator" : "sandbox";
  return { target, liveWritesAllowed: target === "live" && allowLive };
}

/**
 * Why every mutation control is disabled when the target is live and
 * `liveWritesAllowed` is false. Names the two variables that decide it.
 */
export const MUTATIONS_BLOCKED_REASON =
  "Live writes are refused: Studio is running with PAYPAL_ENVIRONMENT=live " +
  "and STUDIO_ALLOW_LIVE is not set. Only whoever starts the process can " +
  "grant it — no button here can.";
