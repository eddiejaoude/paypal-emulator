"use client";

/**
 * The chaos settings form: added latency, an error rate and a 429 rate that
 * the emulator applies to EVERY call (lib/chaos.ts).
 *
 * Deliberately a form with one Apply button rather than three live sliders:
 * chaos is a mode you switch into and out of, and a control that took effect
 * mid-drag would answer the request that saved it.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { updateChaosSettings } from "@/app/actions/chaos";
import {
  CHAOS_MAX_LATENCY_MS,
  CHAOS_MAX_RETRY_AFTER_SECONDS,
  chaosEnabled,
  chaosSummary,
  type ChaosSettings,
} from "@/lib/chaos";

const NUMBER_FIELD =
  "w-20 rounded border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-right " +
  "font-mono text-xs text-zinc-200 focus:border-zinc-500 focus:outline-none";

function Knob({
  id,
  label,
  hint,
  unit,
  min,
  max,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  unit: string;
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-4 py-3.5">
      <div>
        <label htmlFor={id} className="text-xs font-medium text-zinc-300">
          {label}
        </label>
        <p className="mt-0.5 text-xs text-zinc-400">{hint}</p>
      </div>
      <div className="flex flex-shrink-0 items-center gap-2">
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className={NUMBER_FIELD}
        />
        <span className="w-6 text-xs text-zinc-400">{unit}</span>
      </div>
    </div>
  );
}

export function ChaosSettingsForm({ initial }: { initial: ChaosSettings }) {
  const [settings, setSettings] = useState(initial);
  const [saved, setSaved] = useState<ChaosSettings>(initial);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not save the chaos settings. Reload the page to see " +
      "what the emulator is using, then apply again.",
  });

  // `initial` is the stored chaos config. A reset zeroes it server-side and
  // revalidates this page, so both the editable values and the saved baseline
  // (which is what "Apply" being enabled is derived from) have to follow the
  // new prop. Reconciled during render rather than in an effect.
  const nextSeeded = `${initial.latencyMs}\0${initial.errorRate}\0${initial.rateLimitRate}\0${initial.retryAfterSeconds}`;
  const [seeded, setSeeded] = useState(nextSeeded);
  if (nextSeeded !== seeded) {
    setSeeded(nextSeeded);
    setSettings(initial);
    setSaved(initial);
  }

  const dirty =
    settings.latencyMs !== saved.latencyMs ||
    settings.errorRate !== saved.errorRate ||
    settings.rateLimitRate !== saved.rateLimitRate ||
    settings.retryAfterSeconds !== saved.retryAfterSeconds;

  function apply(next: ChaosSettings) {
    run(() => updateChaosSettings(next), {
      onSuccess: (result) => {
        // The stored values, not the typed ones: the server clamps, and the
        // form has to show what the emulator will actually do.
        setSettings(result.settings);
        setSaved(result.settings);
      },
    });
  }

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
      <Knob
        id="chaos-latency"
        label="Added latency"
        hint="Milliseconds added to every emulated response."
        unit="ms"
        min={0}
        max={CHAOS_MAX_LATENCY_MS}
        value={settings.latencyMs}
        onChange={(latencyMs) => setSettings({ ...settings, latencyMs })}
      />
      <Knob
        id="chaos-error-rate"
        label="Error rate"
        hint="Share of calls answered 500 INTERNAL_SERVER_ERROR."
        unit="%"
        min={0}
        max={100}
        value={settings.errorRate}
        onChange={(errorRate) => setSettings({ ...settings, errorRate })}
      />
      <Knob
        id="chaos-rate-limit"
        label="429 rate"
        hint="Share of calls answered 429 RATE_LIMIT_REACHED."
        unit="%"
        min={0}
        max={100}
        value={settings.rateLimitRate}
        onChange={(rateLimitRate) =>
          setSettings({ ...settings, rateLimitRate })
        }
      />
      <Knob
        id="chaos-retry-after"
        label="Retry-After"
        hint="What a chaos 429 asks callers to wait before retrying."
        unit="s"
        min={1}
        max={CHAOS_MAX_RETRY_AFTER_SECONDS}
        value={settings.retryAfterSeconds}
        onChange={(retryAfterSeconds) =>
          setSettings({ ...settings, retryAfterSeconds })
        }
      />

      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <p
          className={`text-xs ${chaosEnabled(saved) ? "text-amber-300" : "text-zinc-400"}`}
          data-testid="chaos-status"
        >
          {chaosEnabled(saved)
            ? `Chaos on: ${chaosSummary(saved)}`
            : "Chaos off: the emulator answers normally."}
        </p>
        <div className="flex flex-shrink-0 items-center gap-2">
          {chaosEnabled(saved) && (
            <Button
              variant="ghost"
              disabled={isPending}
              onClick={() =>
                apply({
                  ...settings,
                  latencyMs: 0,
                  errorRate: 0,
                  rateLimitRate: 0,
                })
              }
            >
              Turn off
            </Button>
          )}
          <Button
            disabled={isPending || !dirty}
            onClick={() => apply(settings)}
            className="disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPending ? "Applying…" : "Apply chaos"}
          </Button>
        </div>
      </div>

      {error && (
        <p className="px-4 py-3 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
