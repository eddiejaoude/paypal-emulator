import { chipStyles, type ChipHue } from "@/components/ui/badge";
import type { RunStatus, StepStatus } from "@/lib/workflow-runner";

/**
 * A run's and a step's state as a chip. The hue is the outcome (PayPal Emulator's
 * chip vocabulary, components/ui/badge.tsx) and the word is always there, so
 * colour is never the only thing that says a step failed.
 */
const RUN: Record<RunStatus, { hue: ChipHue; label: string }> = {
  running: { hue: "queued", label: "Running" },
  paused: { hue: "waiting", label: "Waiting for approval" },
  passed: { hue: "settled", label: "Passed" },
  failed: { hue: "failed", label: "Failed" },
};

const STEP: Record<StepStatus, { hue: ChipHue; label: string }> = {
  "not-run": { hue: "inert", label: "Not run" },
  passed: { hue: "settled", label: "Passed" },
  failed: { hue: "failed", label: "Failed" },
  paused: { hue: "waiting", label: "Waiting for approval" },
  approved: { hue: "settled", label: "Approved" },
};

const CHIP =
  "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium";

export function RunStatusChip({ status }: { status: RunStatus }) {
  const { hue, label } = RUN[status];
  return <span className={`${CHIP} ${chipStyles[hue]}`}>{label}</span>;
}

export function StepStatusChip({ status }: { status: StepStatus }) {
  const { hue, label } = STEP[status];
  return <span className={`${CHIP} ${chipStyles[hue]}`}>{label}</span>;
}
