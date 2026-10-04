"use client";

/**
 * The sandbox test scenario picker (#351): the scenarios PayPal documents for
 * one operation, and for the chosen one the answer to expect, every value it
 * writes and the PayPal page that defines it, all before anything is sent.
 *
 * Presentational. The API Explorer renders it with an "Insert values" button
 * and the Test Lab with a link into the Explorer; what the button does is
 * the caller's, passed as `action`.
 */

import type { ReactNode } from "react";

import {
  SCENARIO_KIND_LABEL,
  SCENARIO_KINDS,
  scenarioValues,
  type SandboxScenario,
} from "@/lib/sandbox-scenarios";
import { Select } from "@/components/ui/select";

export function ScenarioPicker({
  idPrefix,
  scenarios,
  selectedId,
  onSelect,
  action,
}: {
  /** Prefix for element ids, so two pickers on one page stay distinct. */
  idPrefix: string;
  /** Only the scenarios that apply: the list is what the picker can offer. */
  scenarios: readonly SandboxScenario[];
  /** The chosen scenario's id, or "" for none. */
  selectedId: string;
  onSelect: (id: string) => void;
  /** The control that acts on the chosen scenario. */
  action: (scenario: SandboxScenario) => ReactNode;
}) {
  const selected =
    scenarios.find((scenario) => scenario.id === selectedId) ?? null;
  const selectId = `${idPrefix}-scenario`;

  return (
    <div className="flex flex-col gap-3">
      <div>
        <label
          htmlFor={selectId}
          className="block text-xs font-medium text-zinc-400"
        >
          Test scenario
        </label>
        <Select
          id={selectId}
          value={selected?.id ?? ""}
          onChange={(event) => onSelect(event.target.value)}
        >
          <option value="">Choose a test scenario</option>
          {SCENARIO_KINDS.map((kind) => {
            const group = scenarios.filter(
              (scenario) => scenario.kind === kind,
            );
            return group.length === 0 ? null : (
              <optgroup key={kind} label={SCENARIO_KIND_LABEL[kind]}>
                {group.map((scenario) => (
                  <option key={scenario.id} value={scenario.id}>
                    {scenario.label}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </Select>
      </div>

      {selected && (
        // `relative` makes this box the containing block of the link's
        // sr-only text below. Without it that absolutely positioned span
        // escapes the dashboard's scroll container (which is not
        // positioned) and stretches the document, so the whole window
        // scrolls by the panel's depth.
        <div className="relative flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
          <div>
            <p className="text-xs font-medium text-zinc-300">
              What PayPal answers
            </p>
            <p
              className="mt-1 text-xs text-zinc-300"
              data-testid={`${idPrefix}-scenario-expected`}
            >
              {selected.expected}
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              Offline, the local emulator answers the same way: it reads the
              same PayPal table this scenario was built from.
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-zinc-300">
              Values it inserts
            </p>
            <ul className="mt-1 flex flex-col gap-0.5 text-xs text-zinc-400">
              {scenarioValues(selected).map((value) => (
                <li key={value.field} className="break-words">
                  <span className="font-mono text-zinc-300">{value.field}</span>{" "}
                  <span className="font-mono">{value.value}</span>
                  {value.onlyIfBlank && " (only if the request has none yet)"}
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {action(selected)}
            <a
              href={selected.source}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              Where PayPal defines this <span aria-hidden="true">↗</span>
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
