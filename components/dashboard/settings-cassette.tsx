"use client";

import { useState } from "react";
import {
  removeCassette,
  updateCassetteMode,
  updateCassetteStrict,
} from "@/app/actions/cassette";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { CASSETTE_MODES, type CassetteMode } from "@/lib/cassette";
import { MODE_CONTROL_LABEL, MODE_LABEL } from "@/lib/mode-copy";
import type { CassetteSummary } from "@/lib/cassette-store";
import { InlineError } from "@/components/ui/inline-error";

/**
 * Cassette record / replay, on the Settings page.
 *
 * Three exclusive states, so a radio group rather than three switches: Studio
 * is recording, replaying, or doing neither. Which two are available depends on
 * the mode — recording needs a real target, replaying needs the emulator behind
 * it — and the unavailable one is disabled WITH its reason on screen, because
 * "why is this greyed out" is the question a hidden control never answers. The
 * server enforces the same rule regardless (app/actions/cassette.ts).
 *
 * Timestamps are deliberately not formatted here: a cassette's name IS the
 * instant it was started, and printing it verbatim keeps this section free of
 * locale- and engine-dependent date rendering.
 */

interface Props {
  mode: CassetteMode;
  strict: boolean;
  /** The cassette the open recording session appends to, if any. */
  session: string | null;
  cassettes: CassetteSummary[];
  /** Studio's current mode — record needs sandbox, replay needs offline. */
  offline: boolean;
}

const MODE_COPY: Record<CassetteMode, { label: string; description: string }> =
  {
    off: {
      label: "Off",
      description: "Proxy normally — nothing is recorded or replayed.",
    },
    record: {
      label: "Record",
      description:
        "Write every proxied call to a cassette file. Sandbox only; tokens and card data are masked before anything is written.",
    },
    replay: {
      label: "Replay",
      description:
        "Answer from the recorded cassettes. A call that was never recorded falls through to the emulator. Offline only.",
    },
  };

export function CassetteSettings({
  mode,
  strict,
  session,
  cassettes,
  offline,
}: Props) {
  const [current, setCurrent] = useState(mode);
  const [strictOn, setStrictOn] = useState(strict);
  const [openSession, setOpenSession] = useState(session);
  const [deleted, setDeleted] = useState<string[]>([]);
  const { run, isPending, error } = useServerAction({
    // The mode radio and strict switch both pass an onError that reverts the
    // control and drops the message (:129-132, :181-183), and the hook only
    // fills `error` when there is no onError, so the InlineError below is
    // reached by removeCassette alone. Word it for the delete (#415 review).
    fallbackError:
      "Studio could not delete that cassette. Reload the page to see " +
      "whether it went, then try again.",
  });

  // Every one of these three is a server setting the radio group and switch
  // only mirror: a reset, or a mode change made on another tab, revalidates
  // this page and the controls must show what the proxy will actually do.
  // Reconciled during render, not in an effect (`sidebar.tsx` does the same).
  const nextSeeded = `${mode}\0${strict}\0${session ?? ""}`;
  const [seeded, setSeeded] = useState(nextSeeded);
  if (nextSeeded !== seeded) {
    setSeeded(nextSeeded);
    setCurrent(mode);
    setStrictOn(strict);
    setOpenSession(session);
  }

  const unavailable = (candidate: CassetteMode): string | null => {
    if (candidate === "record" && offline) {
      return `Set ${MODE_CONTROL_LABEL} to ${MODE_LABEL.sandbox} to record.`;
    }
    if (candidate === "replay" && !offline) {
      return `Set ${MODE_CONTROL_LABEL} to ${MODE_LABEL.offline} to replay.`;
    }
    return null;
  };

  const visible = cassettes.filter((c) => !deleted.includes(c.name));

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
      {/* Mode */}
      <fieldset className="px-4 py-4">
        <legend className="text-xs font-medium text-zinc-300">
          Cassette mode
        </legend>
        <div className="mt-2 flex flex-col gap-2">
          {CASSETTE_MODES.map((candidate) => {
            const reason = unavailable(candidate);
            return (
              <label
                key={candidate}
                className={`flex items-start gap-2.5 rounded-md border px-3 py-2.5 ${
                  current === candidate
                    ? "border-violet-900/50 bg-violet-950/20"
                    : "border-zinc-800 bg-zinc-900"
                } ${reason ? "opacity-50" : "cursor-pointer"}`}
              >
                <input
                  type="radio"
                  name="cassette-mode"
                  value={candidate}
                  checked={current === candidate}
                  disabled={!!reason || isPending}
                  onChange={() => {
                    const previous = current;
                    setCurrent(candidate);
                    run(() => updateCassetteMode(candidate), {
                      onSuccess: (result) =>
                        setOpenSession(result.session ?? null),
                      onError: () => setCurrent(previous),
                    });
                  }}
                  className="mt-0.5 accent-violet-500"
                />
                <span>
                  <span className="text-xs font-medium text-zinc-200">
                    {MODE_COPY[candidate].label}
                  </span>
                  <span className="mt-0.5 block text-xs text-zinc-400">
                    {MODE_COPY[candidate].description}
                    {reason ? ` ${reason}` : ""}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {current === "record" && openSession && (
          <p className="mt-2 text-xs text-violet-300">
            Recording to{" "}
            <span className="font-mono text-zinc-300">{openSession}</span> —
            switching to Off closes it.
          </p>
        )}
        {error && <InlineError>{error}</InlineError>}
      </fieldset>

      {/* Strict replay */}
      <div className="px-4 py-4">
        <label className="flex items-start justify-between gap-4">
          <span>
            <span className="text-xs font-medium text-zinc-300">
              Strict replay
            </span>
            <span className="mt-0.5 block text-xs text-zinc-400">
              Answer an unrecorded call with{" "}
              <span className="font-mono">599 STUDIO_CASSETTE_MISS</span>{" "}
              instead of falling through to the emulator — what a CI run wants,
              so a missing recording fails loudly.
            </span>
          </span>
          <input
            type="checkbox"
            checked={strictOn}
            disabled={isPending}
            onChange={(event) => {
              const next = event.target.checked;
              setStrictOn(next);
              run(() => updateCassetteStrict(next), {
                onError: () => setStrictOn(!next),
              });
            }}
            className="mt-0.5 flex-shrink-0 accent-violet-500"
          />
        </label>
      </div>

      {/* Cassettes on disk */}
      <div className="px-4 py-4">
        <p className="text-xs font-medium text-zinc-300">Cassettes</p>
        {visible.length === 0 ? (
          <p className="mt-0.5 text-xs text-zinc-400">
            None yet — record a sandbox session to write one.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1.5">
            {visible.map((cassette) => (
              <li
                key={cassette.name}
                className="flex items-center justify-between gap-3 rounded border border-zinc-800 bg-zinc-950/40 px-3 py-2"
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-[11px] text-zinc-300">
                    {cassette.name}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-zinc-400">
                    {cassette.entries}{" "}
                    {cassette.entries === 1 ? "exchange" : "exchanges"} ·{" "}
                    {Math.max(1, Math.round(cassette.bytes / 1024))} KB ·{" "}
                    {cassette.environment}
                  </span>
                </span>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={isPending}
                  onClick={() =>
                    run(() => removeCassette(cassette.name), {
                      onSuccess: () =>
                        setDeleted((names) => [...names, cassette.name]),
                    })
                  }
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
