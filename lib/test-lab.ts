/**
 * What the Test Lab (`/dashboard/sandbox`) is aimed at.
 *
 * The page is one form after another that POSTs somewhere real, so "where do
 * these calls land" is the first thing it has to answer — and the answer is
 * PayPal Emulator's mode: the built-in emulator, or the developer's PayPal sandbox.
 *
 * Deliberately a pure module with no `process.env` access and no
 * `server-only` import: the page resolves the answer on the SERVER and hands
 * it down as props, the client component only renders it, and the unit test
 * can exercise both targets without a database.
 */

import { MODE_LABEL } from "@/lib/mode-copy";

/** Where a Test Lab action's HTTP call actually goes. */
export type TestLabTarget = "emulator" | "sandbox";

/** The task selected in the Test Lab's URL-backed tab strip. */
export type TestLabTabId =
  "orders" | "subscriptions" | "webhooks" | "scenarios" | "reference";

/** One shared order and spelling for the task tabs and their audits. */
export const TEST_LAB_TABS = [
  { id: "orders", label: "Orders" },
  { id: "subscriptions", label: "Subscriptions" },
  { id: "webhooks", label: "Webhooks" },
  { id: "scenarios", label: "Scenarios" },
  { id: "reference", label: "Reference" },
] as const satisfies ReadonlyArray<{
  id: TestLabTabId;
  label: string;
}>;

interface TestLabTabInput {
  /** Raw `?tab=` value. This is external input and must be validated here. */
  tab: string | null;
  target: TestLabTarget;
  hasReference: boolean;
  /** A valid `?simulate=` deep link should open the Webhooks task. */
  hasSimulatorEvent: boolean;
}

/**
 * Resolve URL input to a tab that exists for the current Test Lab mode.
 *
 * An explicit, available tab wins. A valid simulator deep link is the
 * fallback when `?tab=` is absent or invalid; all other input lands on Orders.
 */
export function resolveTestLabTab({
  tab,
  target,
  hasReference,
  hasSimulatorEvent,
}: TestLabTabInput): TestLabTabId {
  switch (tab) {
    case "orders":
    case "subscriptions":
    case "webhooks":
      return tab;
    case "scenarios":
      if (target === "emulator") return tab;
      break;
    case "reference":
      if (hasReference) return tab;
      break;
  }

  return hasSimulatorEvent ? "webhooks" : "orders";
}

/**
 * Taken from MODE_LABEL rather than spelled again: this page's target IS the
 * mode, so a second spelling of it would leave two names for one state on two
 * screens.
 */
export const TEST_LAB_TARGET_LABELS: Record<TestLabTarget, string> = {
  emulator: MODE_LABEL.offline,
  sandbox: MODE_LABEL.sandbox,
};

export interface TestLabMode {
  target: TestLabTarget;
}

export interface TestLabModeInput {
  /** `await isOffline()` — whether PayPal Emulator resolved onto its own emulator. */
  offline: boolean;
}

/**
 * Resolve the target from PayPal Emulator's mode.
 *
 * Kept as a function rather than inlined at the page: the target and the
 * labels it is rendered with are one fact, and a page that derived the target
 * itself is how the console line and the on-screen badge came to disagree.
 */
export function resolveTestLabMode({ offline }: TestLabModeInput): TestLabMode {
  return { target: offline ? "emulator" : "sandbox" };
}
