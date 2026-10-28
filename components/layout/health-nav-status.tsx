"use client";

import { useEffect, useState } from "react";
import { chipStyles, type ChipHue } from "@/components/ui/badge";
import {
  healthBadgeLabel,
  healthStatusSentence,
  isHealthSummary,
  HEALTH_CHECKING_SENTENCE,
  HEALTH_UNAVAILABLE_SENTENCE,
  type HealthOverallStatus,
  type HealthSummary,
} from "@/lib/health-summary";

export type HealthNavState =
  | { phase: "loading" }
  | { phase: "ready"; summary: HealthSummary }
  | { phase: "unavailable" };

/**
 * One hue per verdict. The two stateless rows, `Checking` and `Unknown`, stay
 * on `inert` grey rather than on the chip vocabulary's `unknown` violet:
 * #452 asked for a NEUTRAL badge when no verdict exists, and violet is the
 * rail's accent for the active API target (see the "Local emulator" chip), so
 * a violet Health row would read as a target badge rather than as "no answer".
 */
const STATUS_HUE: Record<Exclude<HealthOverallStatus, "unknown">, ChipHue> = {
  pass: "settled",
  warn: "waiting",
  fail: "failed",
};

/**
 * Run one health request for the mounted dashboard shell. A target/profile
 * change starts a fresh request; server-pushed data changes are debounced so a
 * webhook burst gets one check rather than one emulator or PayPal probe per
 * delivery. There is deliberately no interval and no focus polling.
 */
export function useHealthNavStatus(contextKey: string): HealthNavState {
  const [state, setState] = useState<HealthNavState>({ phase: "loading" });

  useEffect(() => {
    let debounceId: number | undefined;
    let request: AbortController | undefined;

    const load = async (showLoading: boolean) => {
      request?.abort();
      request = new AbortController();
      if (showLoading) setState({ phase: "loading" });

      try {
        const response = await fetch("/api/paypal-emulator/health", {
          cache: "no-store",
          signal: request.signal,
        });
        if (!response.ok) {
          setState({ phase: "unavailable" });
          return;
        }

        const body: unknown = await response.json();
        setState(
          isHealthSummary(body)
            ? { phase: "ready", summary: body }
            : { phase: "unavailable" },
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        setState({ phase: "unavailable" });
      }
    };

    void load(true);

    const refreshAfterDataChange = () => {
      window.clearTimeout(debounceId);
      debounceId = window.setTimeout(() => void load(false), 300);
    };
    window.addEventListener("paypal:synced", refreshAfterDataChange);

    return () => {
      window.clearTimeout(debounceId);
      request?.abort();
      window.removeEventListener("paypal:synced", refreshAfterDataChange);
    };
  }, [contextKey]);

  return state;
}

/** Persistent status chip. Unlike feed counts, healthy zero-attention stays visible. */
export function HealthNavBadge({ state }: { state: HealthNavState }) {
  let label = "Checking";
  let sentence = HEALTH_CHECKING_SENTENCE;
  let hue: ChipHue = "inert";

  if (state.phase === "unavailable") {
    label = "Unknown";
    sentence = HEALTH_UNAVAILABLE_SENTENCE;
  } else if (state.phase === "ready") {
    label = healthBadgeLabel(state.summary);
    sentence = healthStatusSentence(state.summary);
    hue =
      state.summary.overallStatus === "unknown"
        ? "inert"
        : STATUS_HUE[state.summary.overallStatus];
  }

  return (
    <span
      className={`ml-auto rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${chipStyles[hue]}`}
      title={sentence}
    >
      <span aria-hidden>{label}</span>
      {/*
       * The whole sentence, once: the visible label is hidden from the
       * accessibility tree so the link's name is "Health . Health status: 3
       * passing, 2 warnings, 1 failing" rather than the abbreviation and then
       * the sentence. The leading full stop is what puts a pause between the
       * row's name and its status.
       */}
      <span className="sr-only">. {sentence}</span>
    </span>
  );
}
