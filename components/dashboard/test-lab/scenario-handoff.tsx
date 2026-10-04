"use client";

/**
 * The sandbox test scenarios beside a Test Lab step (#351).
 *
 * The Test Lab's forms carry no card fields and no headers, and its calls go
 * straight to the target rather than through the recording proxy, so a
 * scenario cannot be inserted or recorded here. What the Test Lab CAN do is
 * show which scenarios PayPal documents for the call the step makes, with the
 * answer to expect, and hand the chosen one to the API Explorer, which
 * inserts its values and records the request against it.
 */

import { useState } from "react";

import { scenariosFor } from "@/lib/sandbox-scenarios";
import { ScenarioPicker } from "@/components/dashboard/scenario-picker";
import { ButtonLink } from "@/components/ui/button";

export function ScenarioHandoff({
  idPrefix,
  operationId,
}: {
  idPrefix: string;
  /** The API Explorer operation id of the call this step makes. */
  operationId: string;
}) {
  const [choice, setChoice] = useState("");
  const scenarios = scenariosFor(operationId);
  if (scenarios.length === 0) return null;

  return (
    <details className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3">
      <summary className="cursor-pointer text-xs font-medium text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
        Test scenarios for this call ({scenarios.length})
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-xs text-zinc-400">
          PayPal&apos;s documented test values for{" "}
          <span className="font-mono">{operationId}</span>. They run from the
          API Explorer, which inserts the values into the request and records it
          against the scenario.
        </p>
        <ScenarioPicker
          idPrefix={idPrefix}
          scenarios={scenarios}
          selectedId={choice}
          onSelect={setChoice}
          action={(scenario) => (
            <ButtonLink
              href={`/dashboard/explorer?op=${encodeURIComponent(operationId)}&scenario=${encodeURIComponent(scenario.id)}`}
              variant="primary"
            >
              Open in API Explorer
            </ButtonLink>
          )}
        />
      </div>
    </details>
  );
}
