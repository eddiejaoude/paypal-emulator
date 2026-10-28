import type { ReactNode } from "react";

/**
 * Environment hues: WHERE a call went, never how it went (#270).
 *
 * A separate table from badge.tsx's `hueStyles` and `chipStyles` on purpose,
 * and it must stay one. Those colour an OUTCOME (settled, waiting, failed),
 * and an environment is a place, not a result: folding `live` into them would
 * have to call live either a failure or a success, and it is neither. Before
 * this table the Requests view and the Test Lab each kept their own copy, and
 * the copies disagreed: the emulator at two opacities, and the sandbox green
 * on one screen and amber on the other.
 *
 * - `emulator` is violet, the colour the sidebar's API target, the Connect
 *   wizard and the docs ("violet = offline everywhere", CONTRIBUTING.md) have
 *   always given the local emulator.
 * - `sandbox` is green. It is the colour the sidebar's API target
 *   (components/layout/env-toggle.tsx) and the Connect wizard already paint
 *   the sandbox, and the one the docs name for it (app/docs/modes/page.mdx:
 *   "PayPal sandbox (green)", simulated money, never real money). The Test
 *   Lab's amber was the wrong one: amber is PayPal Emulator's warning hue, the one the
 *   rail's `sandbox ?` badge wears for a profile nobody has verified, and the
 *   one the API target and the strip above every page wear while the sandbox
 *   snapshot is open (#665), so the Test Lab printed "no real money moves" in
 *   the colour that means "check this" a few hundred pixels from badges that
 *   do mean it.
 * - `live` is fuchsia, a family no outcome, method or other environment uses,
 *   so real money can never be mistaken for any of them. PayPal Emulator refuses to
 *   start against live PayPal (`liveIntentDeclared` in lib/env-flags.ts), so
 *   no screen renders it today; it is here so the first live target gets its
 *   own colour rather than the emulator fallback below, which would call real
 *   money local.
 * - `cassette` is teal: a recorded sandbox answer replayed (#44), so a
 *   replayed exchange never reads as one that just happened against PayPal.
 *
 * Every entry is the chip surface badge.tsx's `chipStyles` uses: a `/50`
 * border and a `/40` fill over the row or panel behind it.
 */
export type Environment = "emulator" | "sandbox" | "live" | "cassette";

export const environmentChipStyles: Record<Environment, string> = {
  emulator: "border-violet-900/50 bg-violet-950/40 text-violet-400",
  sandbox: "border-green-900/50 bg-green-950/40 text-green-400",
  live: "border-fuchsia-900/50 bg-fuchsia-950/40 text-fuchsia-400",
  cassette: "border-teal-900/50 bg-teal-950/40 text-teal-300",
};

function isEnvironment(target: string): target is Environment {
  return Object.hasOwn(environmentChipStyles, target);
}

/**
 * A recorded call's environment as a compact chip: the API Requests table,
 * the recurring-error inbox and the contract compare view. The log stores
 * `target` as a plain string, and one outside the table keeps the emulator's
 * paint, as the Requests view always gave it.
 */
export function EnvironmentChip({
  target,
  children,
}: {
  target: string;
  children: ReactNode;
}) {
  const paint = isEnvironment(target)
    ? environmentChipStyles[target]
    : environmentChipStyles.emulator;
  return (
    <span
      className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${paint}`}
    >
      {children}
    </span>
  );
}
