/**
 * What the Test Lab (`/dashboard/sandbox`) is aimed at.
 *
 * The page is one form after another that POSTs somewhere real, so "where do
 * these calls land" is the first thing it has to answer — and the answer is
 * Studio's mode: the built-in emulator, or the developer's PayPal sandbox.
 *
 * Deliberately a pure module with no `process.env` access and no
 * `server-only` import: the page resolves the answer on the SERVER and hands
 * it down as props, the client component only renders it, and the unit test
 * can exercise both targets without a database.
 */

import { MODE_LABEL } from "@/lib/mode-copy";

/** Where a Test Lab action's HTTP call actually goes. */
export type TestLabTarget = "emulator" | "sandbox";

/**
 * The name every surface uses for a target — page, console, docs, tests.
 *
 * Taken from MODE_LABEL rather than spelled again: this page's target IS the
 * mode, so a second spelling of it ("Offline Emulator" here against
 * "Offline" in the rail) was two names for one state on two screens.
 */
export const TEST_LAB_TARGET_LABELS: Record<TestLabTarget, string> = {
  emulator: MODE_LABEL.offline,
  sandbox: MODE_LABEL.sandbox,
};

export interface TestLabMode {
  target: TestLabTarget;
}

export interface TestLabModeInput {
  /** `await isOffline()` — whether Studio resolved onto its own emulator. */
  offline: boolean;
}

/**
 * Resolve the target from Studio's mode.
 *
 * Kept as a function rather than inlined at the page: the target and the
 * labels it is rendered with are one fact, and a page that derived the target
 * itself is how the console line and the on-screen badge came to disagree.
 */
export function resolveTestLabMode({ offline }: TestLabModeInput): TestLabMode {
  return { target: offline ? "emulator" : "sandbox" };
}
